/** Turns a run saved by Studio 1 into a read-only record. The file itself is never rewritten. */
export function legacyRun(old, file) {
  if (!old?.id || old.schema === 2) return null;
  const doing = { active: "parked", next: "parked", deferred: "parked", done: "done" };
  return {
    schema: 1,
    legacy: true,
    file,
    id: old.id,
    title: old.title || old.id,
    goal: old.context?.contract?.goal || old.goal || "",
    status: "record",
    settled: true,
    createdAt: old.createdAt,
    updatedAt: old.updatedAt || old.createdAt,
    outcomes: (old.traceability || []).map((c) => ({
      id: c.id,
      title: c.title || c.rule || c.id,
      check: c.check || "",
      falsifier: c.falsifier || "",
      stage: c.tier === "goal" ? "core" : "reliability",
      // Studio 1 let the team mark its own work, so do not present these as proof.
      status: c.status === "proven" ? "claimed" : "unproven",
      finding: typeof c.evidence === "string" ? c.evidence : "",
    })),
    tasks: (old.backlog || []).map((b) => ({
      id: b.id,
      kind: "build",
      title: b.title,
      status: doing[b.bucket] || "parked",
      note: b.notes || "",
      outcomeIds: [],
      dependsOn: [],
    })),
    reports: (old.directorReports || [])
      .map((r) => ({ id: r.id, at: r.at, text: [r.headline, r.text].filter(Boolean).join("\n") }))
      .reverse(),
    risks: (old.risks || []).map((r) => ({
      id: r.id,
      title: r.title,
      plan: r.detail || "",
      status: r.status === "resolved" ? "resolved" : "open",
      resolution: r.resolutionNote || "",
    })),
  };
}
