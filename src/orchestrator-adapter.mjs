import { spawn } from "node:child_process";
import crypto from "node:crypto";

/**
 * Escapes non-ASCII characters as \uXXXX for Windows stdin piping into CLI MCP bridges.
 */
export function toAsciiJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (ch) => {
    return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
  });
}

/**
 * Detects whether a live T3 Code ACP MCP bridge is available in the environment.
 */
export function getOrchestratorStatus(env = process.env) {
  const hasCall = Boolean(env.T3_ACP_MCP_CALL);
  const hasNode = Boolean(env.T3_ACP_MCP_NODE);
  const hasEndpoint = Boolean(env.T3_ACP_MCP_ENDPOINT);
  const hasAuth = Boolean(env.T3_ACP_MCP_AUTHORIZATION);
  const hasWebhook = Boolean(env.STUDIO_WEBHOOK_URL);
  return {
    available: hasCall && hasNode && hasEndpoint && hasAuth,
    webhookConfigured: hasWebhook,

    missing: [
      !hasCall && "T3_ACP_MCP_CALL",
      !hasNode && "T3_ACP_MCP_NODE",
      !hasEndpoint && "T3_ACP_MCP_ENDPOINT",
      !hasAuth && "T3_ACP_MCP_AUTHORIZATION",
    ].filter(Boolean),
  };
}

/**
 * Calls an orchestrator MCP tool via the T3_ACP_MCP_CALL bridge.
 */
export function callOrchestratorMcp(toolName, args = {}, env = process.env) {
  const status = getOrchestratorStatus(env);
  if (!status.available) {
    return Promise.reject(
      new Error(
        `Live orchestrator bridge unavailable (missing: ${status.missing.join(", ")}). Launch from a T3 Code terminal or use Preview mode.`,
      ),
    );
  }

  return new Promise((resolve, reject) => {
    const payload = toAsciiJson(args);
    const child = spawn(env.T3_ACP_MCP_CALL, [toolName, "-"], {
      env,
      shell: true,
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        return reject(
          new Error(
            `Orchestrator MCP ${toolName} exited ${code}: ${stderr || stdout}`,
          ),
        );
      }
      const trimmed = stdout.trim();
      if (!trimmed) return resolve({});
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed.isError) {
          return reject(
            new Error(
              `Orchestrator MCP ${toolName} error: ${JSON.stringify(parsed)}`,
            ),
          );
        }
        return resolve(parsed.structuredContent ?? parsed);
      } catch (err) {
        return reject(
          new Error(
            `Failed to parse MCP ${toolName} output: ${err.message}\n${trimmed.slice(0, 400)}`,
          ),
        );
      }
    });

    child.stdin.write(payload);
    child.stdin.end();
  });
}

function modelSelectionOf(modelCfg) {
  return {
    instanceId: modelCfg.instanceId || modelCfg.provider,
    model: modelCfg.model,
    options: modelCfg.options || {},
  };
}

/**
 * Launches a fresh orchestrator thread for one Graph node and waits for its typed JSON output.
 */
export async function runLiveNode({
  config,
  runId,
  stepId,
  title,
  roleKey,
  prompt,
  outputSchema,
  workspaceStrategy,
  env = process.env,
}) {
  const orch = config.orchestrator || {};
  const modelCfg = orch.models?.[roleKey] ||
    orch.models?.architect || { provider: "anthropic", model: "claude-opus-4" };
  const clientRequestId = `ats-${runId}-${stepId}-${crypto.randomUUID().slice(0, 8)}`;

  const launchArgs = {
    projectId: orch.projectId,
    title,
    message: prompt,
    modelSelection: modelSelectionOf(modelCfg),
    outputSchema,
    clientRequestId,
    workflowRun: {
      environmentId: orch.environmentId,
      runId,
      workflow: "agent-team-studio",
      step: stepId,
    },
  };
  if (workspaceStrategy) launchArgs.workspaceStrategy = workspaceStrategy;

  const launched = await callOrchestratorMcp(
    "t3_thread_launch",
    launchArgs,
    env,
  );
  const threadId = launched.threadId || launched.thread?.threadId;
  const link = launched.link || launched.thread?.link || null;
  if (!threadId) {
    throw new Error(
      `t3_thread_launch did not return a threadId: ${JSON.stringify(launched)}`,
    );
  }

  for (let i = 0; i < 180; i++) {
    const waited = await callOrchestratorMcp(
      "t3_thread_wait",
      { threadId, timeoutMs: 40000, untilOutput: true },
      env,
    );
    if (waited.output !== undefined && waited.output !== null) {
      return {
        threadId,
        link,
        model: `${modelCfg.provider || modelCfg.instanceId}/${modelCfg.model}`,
        output: waited.output,
      };
    }
    const status = waited.status || waited.run?.status;
    if (
      status &&
      ["failed", "cancelled", "interrupted", "rolled_back"].includes(status)
    ) {
      throw new Error(
        `Orchestrator thread ${threadId} ended with status=${status}`,
      );
    }
    if (status === "completed" && !waited.next) break;
  }

  throw new Error(
    `Orchestrator thread ${threadId} completed without returning typed outputSchema JSON.`,
  );
}

/**
 * Reads a live thread's status, latest assistant update, AND extracts all
 * Reviewer <-> Worker (and Human Lead <-> Worker) interventions (0 LLM tokens).
 */
export async function fetchThreadInterventions(
  threadId,
  { reviewerThreadId = null, env = process.env } = {},
) {
  let afterPosition = -1;
  let thread = {};
  const allItems = [];

  for (let page = 0; page < 12; page++) {
    const res = await callOrchestratorMcp(
      "t3_thread_read",
      {
        threadId,
        view: "messages",
        afterPosition,
        limit: 100,
        maxCharsPerItem: 1400,
      },
      env,
    );
    if (res.thread) thread = res.thread;
    const items = res.items || [];
    for (const it of items) allItems.push(it);
    if (
      !res.hasMore ||
      res.nextPosition === undefined ||
      res.nextPosition === null ||
      res.nextPosition <= afterPosition
    ) {
      break;
    }
    afterPosition = res.nextPosition;
  }

  allItems.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  const latestMsg = [...allItems]
    .reverse()
    .find((it) => it.type === "assistant_message" && it.text?.trim());
  const interventions = [];

  for (let i = 0; i < allItems.length; i++) {
    const it = allItems[i];
    if (
      it.type !== "user_message" ||
      (it.position ?? 0) <= 0 ||
      !it.text?.trim()
    )
      continue;

    const isReviewer =
      (reviewerThreadId && it.senderThreadId === reviewerThreadId) ||
      (it.createdBy === "agent" && Boolean(it.senderThreadId));
    const actor =
      it.createdBy === "user"
        ? "human"
        : isReviewer
          ? "reviewer"
          : "coordinator";
    const actorLabel =
      actor === "human"
        ? "Human Lead"
        : actor === "reviewer"
          ? "Reviewer"
          : "Coordinator";

    let response = null;
    let outcome = null;
    for (let j = i + 1; j < allItems.length; j++) {
      const next = allItems[j];
      if (next.type === "user_message") break;
      if (next.type === "assistant_message" && next.text?.trim()) {
        const clean = next.text.trim();
        if (!response)
          response = {
            position: next.position,
            at: next.updatedAt,
            text: clean,
          };
        else if (!outcome && j <= i + 4)
          outcome = {
            position: next.position,
            at: next.updatedAt,
            text: clean,
          };
      }
    }

    interventions.push({
      id: `pos-${it.position}`,
      position: it.position,
      at: it.updatedAt,
      actor,
      actorLabel,
      senderThreadId: it.senderThreadId || null,
      challenge: it.text.trim(),
      response,
      outcome,
      state: outcome ? "resolved" : response ? "acknowledged" : "pending",
    });
  }

  return {
    threadId,
    title: thread.title || null,
    link: thread.link || null,
    status: thread.status || "unknown",
    branch: thread.branch || null,
    itemCount: thread.itemCount || allItems.length,
    updatedAt: thread.updatedAt || null,
    latestText: latestMsg?.text?.trim() || null,
    interventions,
  };
}

/**
 * Reads recent short reports and lead messages from the top-level Director thread (0 LLM tokens).
 */
export async function fetchDirectorThreadMessages(
  threadId,
  { env = process.env, limit = 30 } = {},
) {
  const res = await callOrchestratorMcp(
    "t3_thread_read",
    {
      threadId,
      view: "messages",
      limit,
      maxCharsPerItem: 1400,
    },
    env,
  );
  const thread = res.thread || {};
  const model = thread.model || null;
  const link = thread.link || null;
  const items = (res.items || [])
    .filter(
      (it) =>
        (it.type === "assistant_message" || it.type === "user_message") &&
        it.text?.trim(),
    )
    .sort((a, b) => (b.position ?? 0) - (a.position ?? 0))
    .map((it) => ({
      position: it.position ?? null,
      author: it.type === "user_message" && it.createdBy === "user" ? "user" : "director",
      model: it.type === "user_message" ? "You" : model,
      text: it.text.trim(),
      at: it.updatedAt || new Date().toISOString(),
      threadId,
      link,
    }));
  return {
    threadId,
    title: thread.title || null,
    link,
    model,
    status: thread.status || "unknown",
    messages: items,
  };
}

/**
 * Spawns a read-only Thinking Partner thread in the orchestrator.
 */
export async function launchThinkingThread({
  config,
  template,
  run,
  topic,
  contextNotes = "",
  env = process.env,
}) {
  const orch = config.orchestrator || {};
  const modelCfg = orch.models?.design ||
    orch.models?.evaluator || { provider: "openai", model: "gpt-5" };
  const title = `Think · ${topic.slice(0, 44)}`;
  const prompt = [
    `ROLE: Read-only ${template?.roles?.thinking?.label || "Thinking Partner"} for ${config.name}.`,
    `ACTIVE GOAL: ${run.title} — ${run.goal}`,
    `TOPIC / LIMITATION TO EXPLORE: ${topic}`,
    contextNotes ? `STARTING THOUGHT: ${contextNotes}` : ``,
    ``,
    `HOW TO COLLABORATE:`,
    `- Stay strictly read-only while exploring ${config.repoPath}.`,
    `- Converge on a small set of clear, observable rules + concrete acceptance checks.`,
    `- When settled, call MCP tool \`studio_hand_to_consolidator\` with runId "${run.id}", title, rule, check, and optional roadmap task.`,
  ]
    .filter(Boolean)
    .join("\n");

  const launched = await callOrchestratorMcp(
    "t3_thread_launch",
    {
      projectId: orch.projectId,
      title,
      message: prompt,
      modelSelection: modelSelectionOf(modelCfg),
      clientRequestId: `ats-think-${run.id}-${crypto.randomUUID().slice(0, 8)}`,
      workflowRun: {
        environmentId: orch.environmentId,
        runId: run.id,
        workflow: "agent-team-studio",
        step: "thinking",
      },
    },
    env,
  );

  return {
    threadId: launched.threadId || launched.thread?.threadId,
    link: launched.link || launched.thread?.link || null,
    title,
    topic,
    model: `${modelCfg.provider || modelCfg.instanceId}/${modelCfg.model}`,
  };
}

export async function notifyConsolidatorThread({
  threadId,
  title,
  rule,
  check,
  backlogNote = "",
  sourceLink = "",
  env = process.env,
}) {
  const msg = [
    `Settled Thinking Partner handoff for **${title}**${sourceLink ? ` (${sourceLink})` : ""}:`,
    `- **Agreed rule:** ${rule}`,
    `- **Success check:** ${check}`,
    backlogNote ? `- **Roadmap update:** ${backlogNote}` : ``,
    ``,
    `Please reconcile this into the shared design notes, update active criteria/backlog, and steer the Worker only if it affects the current slice.`,
  ]
    .filter(Boolean)
    .join("\n");

  await callOrchestratorMcp(
    "t3_thread_send",
    { threadId, message: msg, mode: "queue" },
    env,
  );
  return { notified: true, threadId };
}

export async function notifyDirectorCriteriaSync({
  threadId,
  runId,
  title,
  version,
  goal,
  goalCriteria = [],
  milestoneCriteria = [],
  sourceDocs = [],
  summary = "",
  env = process.env,
}) {
  const lines = [
    `Criteria updated on Studio board (**${title}**, \`runId: "${runId}"\`, **criteria v${version}**).`,
    summary ? `Summary: ${summary}` : "",
    goal ? `- **Goal:** ${goal}` : "",
    sourceDocs.length
      ? `- **Linked design docs:** ${sourceDocs.map((d) => `\`${d.path || d}\``).join(", ")}`
      : "",
    goalCriteria.length
      ? [
          `- **High-level goal success criteria (${goalCriteria.length}):**`,
          ...goalCriteria.map((c) => `  - **${c.title}**: ${c.rule || c.check}`),
        ].join("\n")
      : "",
    milestoneCriteria.length
      ? `- **Milestone checks (${milestoneCriteria.length}):** ${milestoneCriteria.map((c) => c.title).join("; ")}`
      : "",
    ``,
    `Please review these updated criteria against the linked design docs and call \`studio_ack_criteria\` with \`runId: "${runId}"\` and \`version: ${version}\` once aligned.`,
  ].filter(Boolean);

  await callOrchestratorMcp(
    "t3_thread_send",
    { threadId, message: lines.join("\n"), mode: "queue" },
    env,
  );
  return { notified: true, threadId, version };
}

export async function openHumanGateThread({
  config,
  template,
  run,
  gateNodeId,
  env = process.env,
}) {
  const orch = config.orchestrator || {};
  const isDesign = gateNodeId === "gate_design";
  const reviewLabel = template?.humanReviewLabel || "Review";
  const modelCfg = orch.models?.planner ||
    orch.models?.evaluator || { provider: "openai", model: "gpt-5" };
  const title = isDesign
    ? `Sign-Off · ${run.title.slice(0, 38)}`
    : `${reviewLabel} · ${run.title.slice(0, 38)}`;

  const message = isDesign
    ? [
        `Studio run \`${run.id}\` is waiting at **Sign-Off** for approval.`,
        `**Goal:** ${run.context.contract?.goal || run.goal}`,
        `When decided, call MCP tool \`studio_approve\` (or \`studio_revise\`) with \`runId: "${run.id}"\`.`,
      ].join("\n")
    : [
        `Studio run \`${run.id}\` has delivered a candidate build and is waiting at **${reviewLabel}**.`,
        `**Artifact:** ${run.context.deliveryResult?.artifactPath || "(ready)"}`,
        `**Verification guide:** ${run.context.deliveryResult?.reviewInstructions || "Review the delivered artifact."}`,
        `When decided, call MCP tool \`studio_accept\` (or \`studio_feedback\`) with \`runId: "${run.id}"\`.`,
      ].join("\n");

  if (run.context.controlThreadId) {
    await callOrchestratorMcp(
      "t3_thread_send",
      { threadId: run.context.controlThreadId, message, mode: "auto" },
      env,
    );
    return {
      threadId: run.context.controlThreadId,
      link: run.context.controlThreadLink || null,
      model: `${modelCfg.provider || modelCfg.instanceId}/${modelCfg.model}`,
    };
  }

  const launched = await callOrchestratorMcp(
    "t3_thread_launch",
    {
      projectId: orch.projectId,
      title,
      message,
      modelSelection: modelSelectionOf(modelCfg),
      clientRequestId: `ats-${run.id}-${gateNodeId}-${crypto.randomUUID().slice(0, 8)}`,
      workflowRun: {
        environmentId: orch.environmentId,
        runId: run.id,
        workflow: "agent-team-studio",
        step: gateNodeId,
      },
    },
    env,
  );

  return {
    threadId: launched.threadId || launched.thread?.threadId,
    link: launched.link || launched.thread?.link || null,
    model: `${modelCfg.provider || modelCfg.instanceId}/${modelCfg.model}`,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Zero-cost deterministic Preview / Dry-Run simulator so anyone can explore every
 * Studio workflow, cycle, human gate, pause/resume, and rewind locally with zero API keys.
 */
export async function runDryNode({ stepType, payload, run, config, template }) {
  const delayMs = run.options?.fastDryRun ? 20 : 320;
  await sleep(delayMs);

  const fakeThreadId = `preview:${run.id}:${stepType}:${crypto.randomUUID().slice(0, 6)}`;
  const orch = config.orchestrator || {};
  const modelCfg = orch.models?.[payload.roleKey] ||
    orch.models?.architect || { provider: "anthropic", model: "claude-opus-4" };
  const meta = {
    threadId: fakeThreadId,
    link: null,
    model: `${modelCfg.provider || modelCfg.instanceId}/${modelCfg.model} (preview)`,
  };

  if (stepType === "design") {
    return {
      ...meta,
      output: {
        topic: payload.topic,
        summary: `Analyzed "${payload.topic}" against ${template?.name || "Studio"} invariants with minimal, composable rules.`,
        proposedRules: [
          `Derive "${payload.topic}" behavior from shared observable state rather than hidden timers.`,
          `Verify changes with matched controls on identical baselines before tuning constants.`,
        ],
        openQuestions: [
          `Confirm acceptable trade-off bounds for "${payload.topic}" before implementation.`,
        ],
        risks: [
          `Edge-case regression risk on held-out baselines if tuning is overly narrow.`,
        ],
      },
    };
  }

  if (stepType === "contract") {
    const revNote = payload.humanFeedback
      ? ` (Revised: ${payload.humanFeedback})`
      : "";
    const invariants = [
      ...new Set([
        ...(template?.invariants || []),
        ...(config.harness?.invariants || []),
      ]),
    ];
    return {
      ...meta,
      output: {
        milestoneTitle: run.title,
        goal: run.goal + revNote,
        goalCriteria: [
          "Core system delivers believable, predictable user-facing outcomes across ordinary scenarios without fragile tuning.",
          "User actions produce legitimate, recognizable local impact within a normal play/use horizon.",
        ],
        invariants,
        outOfScope: [
          "Unrelated refactoring outside active milestone",
          "Unverified speculative tuning",
        ],
        preRegisteredChecks: [
          {
            name: "Primary baseline & matched control",
            expectedDirection:
              "Candidate change produces clear, expected directional shift with zero regressions.",
            matchedControl:
              "Identical baseline state without candidate intervention.",
            trajectoryCheck:
              "Track progression from initial state through intermediate checkpoints to steady state.",
            falsifier:
              "End-state snapshot passes while system remains frozen or unchanged across the lifecycle.",
          },
          {
            name: "Held-out & stress-case check",
            expectedDirection:
              "Behavior remains non-degenerate under variation in input.",
            matchedControl: "Unmodified main branch baseline.",
            trajectoryCheck:
              "Verify dynamic recovery and turnover across held-out seeds without stalling.",
            falsifier:
              "Zero turnover or stunted equilibrium masked by loose aggregate counts.",
          },
        ],
        undecidedDesignQuestions: [],
      },
    };
  }

  if (stepType === "architect") {
    const replan = run.counters.architectReplans;
    const suffix = replan > 0 ? `-v${replan + 1}` : "";
    return {
      ...meta,
      output: {
        assessment:
          replan > 0
            ? `Fresh replan #${replan + 1}: replacing previous parameter tweak with a cleaner shared mechanism.`
            : `Audit complete. Proposing clean reversible implementation slice(s) in isolated worktrees.`,
        keep: [
          "Existing deterministic verification suite",
          "Clean separation between spec ledger and runtime",
        ],
        simplifyOrRetire: ["Redundant overlapping penalty / fallback rules"],
        contradictions: [],
        slices: [
          {
            id: `slice-a${suffix}`,
            title: "Core mechanism simplification",
            hypothesis:
              "Simplifying overlapping rules improves predictability and preserves existing behavior.",
            predictedUserEffect:
              "Clear cause-and-effect response verified against matched controls.",
            branchName: `exp/${run.id}-core${suffix}`,
            verifyArgs: "default",
          },
          {
            id: `slice-b${suffix}`,
            title: "Alternative curve hypothesis",
            hypothesis:
              "Testing an alternative response curve on identical baseline inputs for side-by-side comparison.",
            predictedUserEffect:
              "Faster visible feedback with comparable stability.",
            branchName: `exp/${run.id}-alt${suffix}`,
            verifyArgs: "default",
          },
        ].slice(0, payload.maxSlices || 1),
      },
    };
  }

  if (stepType === "generator") {
    const { slice, attempt } = payload;
    const sha = crypto
      .createHash("sha1")
      .update(`${run.id}:${slice.id}:${attempt}`)
      .digest("hex")
      .slice(0, 7);
    return {
      ...meta,
      output: {
        sliceId: slice.id,
        status: "ready_for_gate",
        commitSha: sha,
        branch: slice.branchName,
        summary: `Implemented "${slice.title}" (attempt ${attempt}) in isolated worktree and verified matched controls.`,
        metrics: {
          baselineMatched: true,
          edgeCasesChecked: 3,
          regressions: 0,
        },
        caveats: [],
      },
    };
  }

  if (stepType === "evaluator") {
    const scenario = run.options?.dryScenario || "revise-then-pass";
    const evalIdx = run.counters.evaluatorRuns;
    const slices = payload.gateManifest?.slices || [];
    const winner = slices[slices.length - 1]?.sliceId || "slice-a";
    const rubricKeys = (template?.rubric || [{ key: "quality" }]).map(
      (r) => r.key,
    );
    const makeScores = (val) =>
      Object.fromEntries(rubricKeys.map((k) => [k, val]));

    if (scenario === "reject-then-pass" && evalIdx === 0) {
      return {
        ...meta,
        output: {
          verdict: "REJECT",
          winningSliceId: "",
          rubricScores: makeScores(2),
          wholeArtifactInspected: true,
          trajectoryVerified: true,
          proxyGamingDetected: true,
          foundationViable: true,
          rubricAuditNote:
            "Candidate passed narrow proxy counts via an asymmetric hack that breaks lifecycle intent.",
          findings: [
            "Simulated REJECT: candidate relied on an asymmetric hack instead of a shared rule.",
          ],
          targetedFix:
            "Abandon candidate branch and replan around the shared root cause.",
          fastestNextCheck:
            "Compare clean baseline vs. simplified mechanism on held-out cases.",
          needsHumanDecision: false,
          humanQuestion: "",
        },
      };
    }

    if (scenario === "revise-then-pass" && evalIdx === 0) {
      return {
        ...meta,
        output: {
          verdict: "REVISE",
          winningSliceId: winner,
          rubricScores: makeScores(3),
          wholeArtifactInspected: true,
          trajectoryVerified: true,
          proxyGamingDetected: false,
          foundationViable: true,
          rubricAuditNote:
            "Whole-artifact visual & trajectory align with intent, but held-out pace lags slightly.",
          findings: [
            "Core change is promising, but edge-case response is slightly slower than expected on held-out check.",
          ],
          targetedFix:
            "Verify update ordering so downstream state refreshes cleanly before ranking outputs.",
          fastestNextCheck: "Re-run matched control on held-out baseline.",
          needsHumanDecision: false,
          humanQuestion: "",
        },
      };
    }

    return {
      ...meta,
      output: {
        verdict: "PASS",
        winningSliceId: winner,
        rubricScores: makeScores(5),
        wholeArtifactInspected: true,
        trajectoryVerified: true,
        proxyGamingDetected: false,
        foundationViable: true,
        rubricAuditNote:
          "Whole-artifact visuals, lifecycle trajectories, and falsifiers verified against overarching goal with no proxy gaming.",
        findings: [
          "All invariants hold across primary and held-out baselines.",
          "Matched controls confirm expected directional improvement with zero regressions.",
        ],
        targetedFix: "",
        fastestNextCheck: `Ready for delivery and ${template?.humanReviewLabel || "human"} sign-off.`,
        needsHumanDecision: false,
        humanQuestion: "",
      },
    };
  }

  if (stepType === "delivery") {
    return {
      ...meta,
      output: {
        mergedCommit: payload.winnerSlice.commitSha,
        artifactPath: `builds/release-${run.id} (preview)`,
        smokeCheckPassed: true,
        notesUpdated: true,
        reviewInstructions: `Launch the packaged artifact, verify the primary scenario end-to-end, and confirm feel & readability before approving.`,
      },
    };
  }

  if (stepType === "auditor") {
    const ivs = (run.interventions || []).length;
    const openRisks = (run.risks || []).filter((r) => r.status !== "resolved");
    const health =
      openRisks.some((r) => r.severity === "high") || ivs >= 20
        ? "amber"
        : "green";
    return {
      ...meta,
      output: {
        health,
        trajectory: "converging",
        headline:
          health === "amber"
            ? "Team is converging cleanly, with active risks worth closing before expanding scope."
            : "Team is converging cleanly toward the milestone goal with low steer churn.",
        summary: `Audited ${ivs} exchanges, ${(run.traceability || []).length} criteria, and ${openRisks.length} open risk(s) under the ${template?.name || "Studio"} template.`,
        risks: openRisks.length
          ? []
          : [
              {
                severity: "medium",
                title:
                  "Verify end-to-end packaged parity before next tuning cycle",
                detail:
                  "Ensure headless check improvements match the final delivered build prior to human sign-off.",
              },
            ],
        recommendedAction: `Complete current active acceptance checks and freeze for ${template?.humanReviewLabel || "human review"}.`,
        notifyDirector: health !== "green",
      },
    };
  }

  throw new Error(`Unknown dry-run stepType: ${stepType}`);
}
