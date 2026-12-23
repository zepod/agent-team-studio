// Template-driven role prompts. Every node starts with fresh context and
// receives ONLY the structured artifacts defined by its incoming edges.

function combinedInvariants(config, template) {
  const custom = config.harness?.invariants || [];
  const base = template?.invariants || [];
  return [...new Set([...base, ...custom])];
}

function formatBoardSnapshot(run) {
  if (!run) return "";
  const activeTasks = (run.backlog || [])
    .filter((b) => b.bucket === "active" || b.bucket === "next")
    .map((b) => ({
      id: b.id,
      bucket: b.bucket,
      phase: b.phase || null,
      title: b.title,
      owner: b.owner,
      criteria: (b.acceptanceCriteria || []).map((c) => ({
        id: c.id,
        status: c.status,
        text: c.text,
        evidence: c.evidence || "",
      })),
    }));
  const allCriteria = (run.traceability || []).map((t) => ({
    tier: t.tier === "goal" ? "goal" : "milestone",
    phase: t.phase || null,
    title: t.title,
    status: t.status,
    rule: t.rule || "",
    check: t.check || "",
    falsifier: t.falsifier || "",
  }));
  const goalCriteria = allCriteria.filter((t) => t.tier === "goal");
  const milestoneChecks = allCriteria.filter((t) => t.tier !== "goal");
  const criteriaSync = run.criteriaSync
    ? {
        version: run.criteriaSync.version || 0,
        directorAckVersion: run.criteriaSync.directorAckVersion || 0,
        inSync:
          (run.criteriaSync.directorAckVersion || 0) >=
          (run.criteriaSync.version || 0),
        sourceDocs: (run.criteriaSync.sourceDocs || []).map((d) => d.path),
      }
    : null;
  const openRisks = (run.risks || [])
    .filter((r) => r.status !== "resolved")
    .map((r) => ({
      id: r.id,
      severity: r.severity,
      status: r.status,
      title: r.title,
      owner: r.owner,
      linkedTaskId: r.linkedTaskId || null,
    }));
  const teamDefinition = run.teamDefinition || null;
  const activeMembers = (run.teamMembers || [])
    .filter((m) => m.status === "active")
    .map((m) => ({
      role: m.role,
      label: m.label,
      threadId: m.threadId || null,
      model: m.model || null,
    }));
  if (
    !activeTasks.length &&
    !allCriteria.length &&
    !openRisks.length &&
    !teamDefinition
  ) {
    return run.id
      ? `\nSTUDIO BOARD (runId: "${run.id}"):\n- Keep tasks, goal/milestone criteria, risks, and status current via Studio MCP tools (\`studio_update_criteria\`, \`studio_ack_criteria\`, \`studio_update_backlog\`, \`studio_update_risk\`, \`studio_link_thread\`, \`studio_activity\`).`
      : "";
  }
  return [
    ``,
    `STUDIO BOARD (runId: "${run.id}"):`,
    JSON.stringify(
      {
        teamDefinition,
        activeMembers,
        criteriaSync,
        goalCriteria,
        milestoneChecks,
        activeTasks,
        openRisks,
      },
      null,
      2,
    ),
    `BOARD DISCIPLINE:`,
    `- Operate strictly according to \`teamDefinition\` (event-driven checkpoints by default — zero polling timers, single-writer WIP=1 focus, stage-gated execution).`,
    `- Keep **goalCriteria** (2–4 enduring, outcome-oriented success criteria with explicit falsifiers) distinct from **milestoneChecks** and per-task checks.`,
    `- Never let design docs, Studio criteria, and the Lead drift out of sync: if \`criteriaSync.inSync\` is false or linked \`sourceDocs\` changed, reconcile them and call \`studio_ack_criteria\` (or \`studio_update_criteria\`).`,
    `- Post short, plain-language checkpoint reports via \`studio_report\` only on real milestones, verdicts, or blockers — never routine polling chatter.`,
    `- Work directly from the single active task and open risks. Retire or flag stale items rather than working around them.`,
    `- **Separate rubric authorship from building:** Lead Builders NEVER author, redefine, weaken, or self-prove goal/milestone criteria. Rubrics belong to the Human Lead and Independent Critic.`,
    `- **Inspect the whole artifact & full trajectory:** Always produce and inspect whole-system visuals/raw trajectories (e.g. overhead views, multi-stage time-series), never certify from loose summary numbers alone.`,
    `- **Enforce Stage Gates (\`core\` → \`reliability\` → \`polish\`):** Prove Stage 1 (\`core\`) visibly and dynamically BEFORE scheduling Stage 2 (\`reliability\`) or Stage 3 (\`polish\` / UI / ergonomics) work.`,
    `- **Stop patching a rotten foundation:** If 2 revision cycles fail to move core outcomes, or the Critic flags \`foundationViable: false\`, STOP patching and escalate a Pivot / Start-Fresh decision via \`studio_critic_verdict\` or \`studio_pivot\`.`,
    `- Mark a success criterion \`status: "risk"\` ONLY when there is high confidence that without the user's intervention the team may not solve it or may solve it poorly given context—and always supply \`riskReason\` explaining the exact decision or tradeoff needed (use \`testing\` for normal in-progress work).`,
  ].join("\n");
}

export function buildDesignMemoPrompt({
  topic,
  milestoneGoal,
  config,
  template,
}) {
  const roleLabel = template?.roles?.thinking?.label || "Thinking Partner";
  const invariants = combinedInvariants(config, template);
  return [
    `ROLE: Read-only ${roleLabel} for ${config.name} (${template?.name || "Studio"}).`,
    `TOPIC: ${topic}`,
    `MILESTONE GOAL: ${milestoneGoal}`,
    ``,
    `INSTRUCTIONS:`,
    `- Stay strictly read-only. Inspect relevant design docs and source files in ${config.repoPath}.`,
    `- Respect project invariants:`,
    ...invariants.map((i) => `  - ${i}`),
    `- Propose minimal, composable, verifiable rules. Flag contradictions or open trade-offs explicitly.`,
    `- Return ONLY JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildContractPrompt({
  milestoneTitle,
  milestoneGoal,
  designMemos,
  config,
  template,
}) {
  const invariants = combinedInvariants(config, template);
  return [
    `ROLE: Milestone Contract Synthesizer (${template?.roles?.consolidator?.label || "Consolidator"}) for ${config.name}.`,
    `MILESTONE: ${milestoneTitle}`,
    `GOAL: ${milestoneGoal}`,
    ``,
    `UPSTREAM EXPLORATION MEMOS (JSON):`,
    JSON.stringify(designMemos, null, 2),
    ``,
    `BASE INVARIANTS:`,
    ...invariants.map((i) => `- ${i}`),
    ``,
    `INSTRUCTIONS:`,
    `- Synthesize one authoritative, concise Milestone Contract BEFORE implementation starts.`,
    `- Put broad, enduring, outcome-oriented high-level success criteria in \`goalCriteria\` (what the system/experience must achieve, NOT code-level task checks).`,
    `- Put concrete milestone verification probes (expected direction, matched control, full lifecycle \`trajectoryCheck\`, and explicit \`falsifier\` describing what frozen/degenerate failure looks like) in \`preRegisteredChecks\`.`,
    `- Never allow static end-state snapshots to substitute for dynamic lifecycle/genesis/turnover checks, and separate core system validation from UI/gameplay polish.`,
    `- List any undecided trade-offs requiring human approval at the Sign-Off Gate.`,
    `- Return ONLY JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildArchitectPrompt({
  run = null,
  contract,
  previousRejection,
  maxSlices = 1,
  config,
  template,
}) {
  return [
    `ROLE: Fresh-context Architectural Auditor & Slicer for ${config.name} (${template?.name || "Studio"}).`,
    `Do NOT edit runtime files yet. Keep context tight with targeted searches.`,
    ``,
    `APPROVED MILESTONE CONTRACT:`,
    JSON.stringify(contract, null, 2),
    previousRejection
      ? `\nPREVIOUS APPROACH WAS REJECTED BY EVALUATOR — DO NOT TWEAK CONSTANTS ON THE SAME PATH:\n${JSON.stringify(previousRejection, null, 2)}`
      : ``,
    formatBoardSnapshot(run),
    ``,
    `INSTRUCTIONS:`,
    `- Inspect relevant architecture notes (${config.harness?.notesFile || "docs/DESIGN_NOTES.md"}) and directly related files.`,
    `- Identify what to keep, what to simplify or retire, and any design/runtime contradictions.`,
    `- Propose at most ${maxSlices} reversible slice(s) (prefer 1 clean slice unless competing hypotheses truly require comparison) with concrete, falsifiable acceptance criteria.`,
    `- Return ONLY compact JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildGeneratorPrompt({
  run = null,
  contract,
  slice,
  critique,
  hardFail,
  attempt,
  config,
  template,
}) {
  const workerLabel = template?.roles?.worker?.label || "Implementation Worker";
  const verifyCmd =
    config.harness?.verifyCommand || "(project verification command)";
  return [
    `ROLE: ${workerLabel} for ${config.name} (Slice: ${slice.id}, Attempt ${attempt}).`,
    `Work in an ISOLATED git worktree on branch ${slice.branchName}.`,
    `Never edit the shared design ledger (${config.harness?.notesFile || "docs/DESIGN_NOTES.md"}).`,
    ``,
    `APPROVED MILESTONE CONTRACT:`,
    JSON.stringify(contract, null, 2),
    ``,
    `ASSIGNED SLICE:`,
    JSON.stringify(slice, null, 2),
    hardFail
      ? `\nDETERMINISTIC HARNESS FAILURE TO FIX:\n${JSON.stringify(hardFail, null, 2)}`
      : ``,
    critique
      ? `\nINDEPENDENT REVIEWER CRITIQUE (REVISE):\n${JSON.stringify(critique, null, 2)}`
      : ``,
    formatBoardSnapshot(run),
    ``,
    `INSTRUCTIONS:`,
    `- Implement ONLY this slice cleanly and reversibly with targeted reads.`,
    `- Work strictly within the active stage (prove Core dynamics visibly before Reliability or Interface/Polish).`,
    `- Prefer deleting or rethinking broken rules over stacking compensating constants.`,
    `- Verify locally using: ${verifyCmd}`,
    `- Compare matched controls on identical baselines, capture whole-artifact visual/raw trajectory evidence (not just summary counters), and commit your candidate change on this branch.`,
    `- Update relevant task criteria with observed evidence and surface any newly discovered risks on the Studio board.`,
    `- NEVER author, redefine, weaken, or self-prove goal/milestone criteria or pass thresholds. If a check appears flawed, raise a risk for the Independent Critic / Human Lead instead.`,
    `- Do NOT self-certify final acceptance; the Ground Truth Harness and Independent Critic evaluate it.`,
    `- Return ONLY compact JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildEvaluatorPrompt({
  run = null,
  contract,
  gateManifest,
  config,
  template,
}) {
  const rubricLines = (template?.rubric || []).map(
    (r) => `- ${r.key} (${r.label}): ${r.detail}`,
  );
  return [
    `ROLE: Skeptical Independent Rubric Judge (${template?.roles?.consolidator?.label || "Reviewer"}) for ${config.name}.`,
    `You run in a FRESH context and see ONLY the approved Milestone Contract and the Automated Harness Checkpoint Manifest.`,
    `Do NOT edit runtime files. Do NOT trust unverified claims.`,
    ``,
    `APPROVED MILESTONE CONTRACT:`,
    JSON.stringify(contract, null, 2),
    ``,
    `AUTOMATED HARNESS CHECKPOINT MANIFEST:`,
    JSON.stringify(gateManifest, null, 2),
    formatBoardSnapshot(run),
    ``,
    `RUBRIC (1-5 each):`,
    ...(rubricLines.length
      ? rubricLines
      : ["- quality: overall clarity, correctness, and simplicity."]),
    ``,
    `DECISION RULES:`,
    `- **Whole-Artifact & Anti-Gaming Audit (mandatory):** Set \`wholeArtifactInspected: true\` ONLY if you directly inspected whole-artifact outputs (visual captures, raw trajectories, or end-to-end runs — not merely aggregate summary numbers). Set \`trajectoryVerified: true\` ONLY if you verified progression across lifecycle stages against explicit falsifiers.`,
    `- **Foundation Viability Audit (mandatory):** Ask honestly: is the underlying model/architecture sound, or are we stacking patches onto a rotten foundation? If patching isn't moving core outcomes or complexity is growing without real emergence, set \`foundationViable: false\` and return \`verdict: "PIVOT_RESET"\` so the Human Lead can authorize a clean fresh approach.`,
    `- **Rubric & Stage Integrity:** Return REJECT if the builder self-authored or weakened pass bars, or built Stage 2/3 polish while Stage 1 Core remains unproven. Set \`proxyGamingDetected: true\` and explain in \`rubricAuditNote\`.`,
    `- **PASS Bar:** Return PASS ONLY if \`wholeArtifactInspected\`, \`trajectoryVerified\`, and \`foundationViable\` are all true, \`proxyGamingDetected\` is false, every invariant holds, and matched controls genuinely achieve the overarching goal.`,
    `- Return REVISE with ONE surgical, high-leverage fix and the fastest decisive next check if the foundation is sound but needs adjustment.`,
    `- Return REJECT if the slice relies on hacks/overfitting/proxy-gaming (triggers branch revert & replan).`,
    `- Return PIVOT_RESET if the underlying foundation itself is broken or over-patched and needs a clean restart.`,
    `- Set needsHumanDecision=true for any creative/product trade-off or pivot requiring human judgment.`,
    `- Return ONLY JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildDeliveryPrompt({
  run = null,
  contract,
  winnerSlice,
  evaluatorVerdict,
  gateManifest,
  config,
  template,
}) {
  const reviewLabel = template?.humanReviewLabel || "Review";
  return [
    `ROLE: Atomic Delivery & Packaging Owner for ${config.name}.`,
    `You hold exclusive ownership of the main checkout and build lock for this handoff.`,
    ``,
    `APPROVED CONTRACT:`,
    JSON.stringify(contract, null, 2),
    ``,
    `WINNING SLICE & VERDICT:`,
    JSON.stringify({ winnerSlice, evaluatorVerdict, gateManifest }, null, 2),
    formatBoardSnapshot(run),
    ``,
    `INSTRUCTIONS:`,
    `- Merge branch ${winnerSlice.branch} (${winnerSlice.commitSha}) cleanly into ${config.orchestrator?.baseBranch || "main"}.`,
    `- Build/package the deliverable artifact and run a clean startup smoke check.`,
    `- Update ${config.harness?.progressFile || "PROGRESS.md"} concisely and ensure completed task criteria and resolved risks are updated on the Studio board.`,
    `- Leave final ${reviewLabel} acceptance to the human lead. Provide exact verification/review instructions.`,
    `- Return ONLY JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildHealthAuditorPrompt({ run, reason, config, template }) {
  const recentReports = (run.directorReports || []).slice(0, 12).map((rep) => ({
    at: rep.at,
    author: rep.author,
    headline: rep.headline,
    text: rep.text,
  }));
  const goalCriteria = (run.traceability || [])
    .filter((t) => t.tier === "goal")
    .map((t) => ({ title: t.title, status: t.status, rule: t.rule, check: t.check }));
  const milestoneChecks = (run.traceability || [])
    .filter((t) => t.tier !== "goal")
    .map((t) => ({ title: t.title, status: t.status, check: t.check }));
  const criteriaSync = run.criteriaSync || null;
  const roadmap = (run.backlog || []).map((b) => ({
    bucket: b.bucket,
    title: b.title,
    owner: b.owner,
    checksPassed: (b.acceptanceCriteria || []).filter(
      (c) => c.status === "passed",
    ).length,
    checksTotal: (b.acceptanceCriteria || []).length,
  }));
  const activeRisks = (run.risks || [])
    .filter((r) => r.status !== "resolved")
    .map((r) => ({ title: r.title, severity: r.severity, status: r.status }));
  const workerLatest =
    Object.values(run.activity || {}).find((a) => a.role === "worker")?.work ||
    null;

  return [
    `ROLE: Independent On-Request ${template?.roles?.auditor?.label || "Team Health Auditor"} for ${config.name}.`,
    `You are a fresh third-party observer evaluating whether the team as a whole is effectively converging on the overarching goal — NOT nitpicking code lines.`,
    `TRIGGER REASON: ${reason}`,
    ``,
    `OVERARCHING GOAL:`,
    run.context?.contract?.goal || run.goal,
    ``,
    `CURRENT TEAM TELEMETRY:`,
    JSON.stringify(
      {
        template: template?.id || run.templateId,
        status: run.status,
        profile: run.profile,
        teamDefinition: run.teamDefinition || null,
        counters: run.counters,
        totalInterventions: (run.interventions || []).length,
        workerLatest,
        criteriaSync,
        goalCriteria,
        milestoneChecks,
        roadmap,
        activeRisks,
        recentDirectorReports: recentReports,
      },
      null,
      2,
    ),
    ``,
    `EVALUATE:`,
    `1. Are Reviewer steers and Worker changes genuinely converging toward the overarching goal, or oscillating / overfitting isolated checks?`,
    `2. **Goodhart / Proxy-Metric Audit:** Are numeric checks going green while raw system trajectories or visuals contradict the overarching goal (e.g., a frozen/stunted baseline passing loose static snapshot bars)? Did the worker author or weaken its own pass bars?`,
    `3. **Phase-Gate Discipline:** Is the team spending effort on UI/ergonomics/playtest polish while foundational core-system criteria remain unproven?`,
    `4. Are token/time budgets being spent effectively, or is the team stuck in micro-loops?`,
    `5. What are the top concrete risks the human lead needs to know right now?`,
    ``,
    `HEALTH RATING:`,
    `- "green": Converging cleanly on real trajectories and intent; risks minor or already mitigated.`,
    `- "amber": Progressing but showing drift, parity gaps, rising steer churn, weak proxy metrics, or an open risk to watch.`,
    `- "red": Stalled, oscillating, proxy-gaming (Goodhart's Law), phase-leaking into polish on a broken core, or off-goal — human intervention recommended.`,
    ``,
    `Set notifyDirector=true whenever health is "amber" or "red" or a high-severity risk exists.`,
    `Return ONLY compact JSON matching the required outputSchema.`,
  ].join("\n");
}
