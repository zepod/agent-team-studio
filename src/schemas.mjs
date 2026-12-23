// Structured JSON Schemas passed to orchestrator agents so every graph
// transition routes on validated data rather than fragile prose parsing.

export const DESIGN_MEMO_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["topic", "summary", "proposedRules", "openQuestions", "risks"],
  properties: {
    topic: { type: "string" },
    summary: { type: "string" },
    proposedRules: { type: "array", items: { type: "string" } },
    openQuestions: { type: "array", items: { type: "string" } },
    risks: { type: "array", items: { type: "string" } },
  },
};

export const MILESTONE_CONTRACT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "milestoneTitle",
    "goal",
    "goalCriteria",
    "invariants",
    "outOfScope",
    "preRegisteredChecks",
    "undecidedDesignQuestions",
  ],
  properties: {
    milestoneTitle: { type: "string" },
    goal: { type: "string" },
    goalCriteria: {
      type: "array",
      description:
        "Broad, outcome-oriented high-level goal success criteria (enduring product/system outcomes, distinct from per-milestone or per-task verification checks).",
      items: { type: "string" },
    },
    invariants: { type: "array", items: { type: "string" } },
    outOfScope: { type: "array", items: { type: "string" } },
    preRegisteredChecks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "name",
          "expectedDirection",
          "matchedControl",
          "trajectoryCheck",
          "falsifier",
        ],
        properties: {
          name: { type: "string" },
          expectedDirection: { type: "string" },
          matchedControl: { type: "string" },
          trajectoryCheck: {
            type: "string",
            description:
              "Lifecycle or time-series behavior verified across stages, not just a single end-state snapshot.",
          },
          falsifier: {
            type: "string",
            description:
              "Concrete degenerate, frozen, or gamed outcome that disproves this check even if a loose summary number looks green.",
          },
        },
      },
    },
    undecidedDesignQuestions: { type: "array", items: { type: "string" } },
  },
};

export const ARCHITECT_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "assessment",
    "keep",
    "simplifyOrRetire",
    "contradictions",
    "slices",
  ],
  properties: {
    assessment: { type: "string" },
    keep: { type: "array", items: { type: "string" } },
    simplifyOrRetire: { type: "array", items: { type: "string" } },
    contradictions: { type: "array", items: { type: "string" } },
    slices: {
      type: "array",
      minItems: 1,
      maxItems: 4,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "title",
          "hypothesis",
          "predictedUserEffect",
          "branchName",
          "verifyArgs",
        ],
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          hypothesis: { type: "string" },
          predictedUserEffect: { type: "string" },
          branchName: { type: "string" },
          verifyArgs: { type: "string" },
        },
      },
    },
  },
};

export const GENERATOR_SLICE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "sliceId",
    "status",
    "commitSha",
    "branch",
    "summary",
    "metrics",
    "caveats",
  ],
  properties: {
    sliceId: { type: "string" },
    status: { type: "string", enum: ["ready_for_gate", "blocked"] },
    commitSha: { type: "string" },
    branch: { type: "string" },
    summary: { type: "string" },
    metrics: {
      type: "object",
      additionalProperties: { type: ["number", "string", "boolean"] },
    },
    caveats: { type: "array", items: { type: "string" } },
  },
};

export const EVALUATOR_VERDICT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "verdict",
    "winningSliceId",
    "rubricScores",
    "wholeArtifactInspected",
    "trajectoryVerified",
    "proxyGamingDetected",
    "foundationViable",
    "rubricAuditNote",
    "findings",
    "targetedFix",
    "fastestNextCheck",
    "needsHumanDecision",
    "humanQuestion",
  ],
  properties: {
    verdict: {
      type: "string",
      enum: ["PASS", "REVISE", "REJECT", "PIVOT_RESET"],
    },
    winningSliceId: { type: "string" },
    rubricScores: {
      type: "object",
      additionalProperties: { type: "integer", minimum: 1, maximum: 5 },
    },
    wholeArtifactInspected: {
      type: "boolean",
      description:
        "True ONLY if the Critic directly inspected whole-artifact outputs (visuals, screenshots, raw state, or end-to-end runs), not merely aggregate summary counters.",
    },
    trajectoryVerified: {
      type: "boolean",
      description:
        "True ONLY if full lifecycle / multi-step progression was verified against falsifiers (not a single static end-state snapshot).",
    },
    proxyGamingDetected: {
      type: "boolean",
      description:
        "True if passing numeric checks mask a frozen, stunted, or degenerate system or if the builder weakened/self-authored pass bars.",
    },
    foundationViable: {
      type: "boolean",
      description:
        "False if the underlying architecture/model is accumulating patches without real progress and should trigger a clean Pivot / Start-Fresh decision.",
    },
    rubricAuditNote: {
      type: "string",
      description:
        "Explicit check of whether the proxy metrics still faithfully reflect the overarching goal, whole-artifact visuals, and lifecycle trajectories.",
    },
    findings: { type: "array", items: { type: "string" } },
    targetedFix: { type: "string" },
    fastestNextCheck: { type: "string" },
    needsHumanDecision: { type: "boolean" },
    humanQuestion: { type: "string" },
  },
};

export const DELIVERY_RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "mergedCommit",
    "artifactPath",
    "smokeCheckPassed",
    "notesUpdated",
    "reviewInstructions",
  ],
  properties: {
    mergedCommit: { type: "string" },
    artifactPath: { type: "string" },
    smokeCheckPassed: { type: "boolean" },
    notesUpdated: { type: "boolean" },
    reviewInstructions: { type: "string" },
  },
};

export const TEAM_HEALTH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "health",
    "trajectory",
    "headline",
    "summary",
    "risks",
    "recommendedAction",
    "notifyDirector",
  ],
  properties: {
    health: { type: "string", enum: ["green", "amber", "red"] },
    trajectory: {
      type: "string",
      enum: ["converging", "oscillating", "drifting", "stalled"],
    },
    headline: { type: "string" },
    summary: { type: "string" },
    risks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "title", "detail"],
        properties: {
          severity: { type: "string", enum: ["high", "medium", "low"] },
          title: { type: "string" },
          detail: { type: "string" },
        },
      },
    },
    recommendedAction: { type: "string" },
    notifyDirector: { type: "boolean" },
  },
};
