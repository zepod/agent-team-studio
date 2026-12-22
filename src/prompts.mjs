// Template-driven role prompts. Every node starts with fresh context and
// receives ONLY the structured artifacts defined by its incoming edges.

function combinedInvariants(config, template) {
  const custom = config.harness?.invariants || [];
  const base = template?.invariants || [];
  return [...new Set([...base, ...custom])];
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
    `- Pre-register concrete checks (expected direction + matched control).`,
    `- List any undecided trade-offs requiring human approval at the Sign-Off Gate.`,
    `- Return ONLY JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildArchitectPrompt({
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
    ``,
    `INSTRUCTIONS:`,
    `- Inspect relevant architecture notes (${config.harness?.notesFile || "docs/DESIGN_NOTES.md"}) and directly related files.`,
    `- Identify what to keep, what to simplify or retire, and any design/runtime contradictions.`,
    `- Propose at most ${maxSlices} reversible slice(s) (prefer 1 clean slice unless competing hypotheses truly require comparison).`,
    `- Return ONLY compact JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildGeneratorPrompt({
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
    ``,
    `INSTRUCTIONS:`,
    `- Implement ONLY this slice cleanly and reversibly with targeted reads.`,
    `- Verify locally using: ${verifyCmd}`,
    `- Compare matched controls on identical baselines and commit your candidate change on this branch.`,
    `- Do NOT self-certify final acceptance; the Automated Harness and Reviewer evaluate it.`,
    `- Return ONLY compact JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildEvaluatorPrompt({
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
    ``,
    `RUBRIC (1-5 each):`,
    ...(rubricLines.length
      ? rubricLines
      : ["- quality: overall clarity, correctness, and simplicity."]),
    ``,
    `DECISION RULES:`,
    `- Return PASS only if every invariant holds, matched controls support the expected direction, and no critical regression exists.`,
    `- Return REVISE with one targeted fix and the fastest useful next check if the approach is sound but needs adjustment.`,
    `- Return REJECT if the approach relies on hacks/overfitting or contradicts the architecture (triggers branch revert & replan).`,
    `- Set needsHumanDecision=true only for an undecided creative/product trade-off requiring human judgment.`,
    `- Return ONLY JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildDeliveryPrompt({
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
    ``,
    `INSTRUCTIONS:`,
    `- Merge branch ${winnerSlice.branch} (${winnerSlice.commitSha}) cleanly into ${config.orchestrator?.baseBranch || "main"}.`,
    `- Build/package the deliverable artifact and run a clean startup smoke check.`,
    `- Update ${config.harness?.progressFile || "PROGRESS.md"} concisely.`,
    `- Leave final ${reviewLabel} acceptance to the human lead. Provide exact verification/review instructions.`,
    `- Return ONLY JSON matching the required outputSchema.`,
  ].join("\n");
}

export function buildHealthAuditorPrompt({ run, reason, config, template }) {
  const recentSteers = (run.statusHistory || []).slice(0, 12);
  const criteria = (run.traceability || []).map((t) => ({
    title: t.title,
    status: t.status,
    check: t.check,
  }));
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
        counters: run.counters,
        totalInterventions: (run.interventions || []).length,
        workerLatest:
          run.statuses?.find((s) => s.role === "worker")?.text || null,
        criteria,
        roadmap,
        activeRisks,
        recentStatuses: recentSteers,
      },
      null,
      2,
    ),
    ``,
    `EVALUATE:`,
    `1. Are Reviewer steers and Worker changes genuinely converging toward the overarching goal, or oscillating / overfitting isolated checks?`,
    `2. Are token/time budgets being spent effectively, or is the team stuck in micro-loops?`,
    `3. What are the top concrete risks the human lead needs to know right now?`,
    ``,
    `HEALTH RATING:`,
    `- "green": Converging cleanly; risks minor or already mitigated.`,
    `- "amber": Progressing but showing drift, parity gaps, rising steer churn, or an open risk to watch.`,
    `- "red": Stalled, oscillating, overfitting, or off-goal — human intervention recommended.`,
    ``,
    `Set notifyDirector=true whenever health is "amber" or "red" or a high-severity risk exists.`,
    `Return ONLY compact JSON matching the required outputSchema.`,
  ].join("\n");
}
