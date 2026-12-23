import fs from "node:fs";
import path from "node:path";

/**
 * Discovers all Team Template JSON files in `templatesDir`.
 * Users can add custom templates simply by dropping a JSON file into `templates/`.
 */
export function loadTemplates(templatesDir) {
  const templates = Object.create(null);
  if (!fs.existsSync(templatesDir)) return templates;
  for (const file of fs.readdirSync(templatesDir).sort()) {
    if (!file.endsWith(".json")) continue;
    try {
      const data = JSON.parse(
        fs.readFileSync(path.join(templatesDir, file), "utf8"),
      );
      const coreRoles = ["director", "consolidator", "worker", "harness"];
      if (
        !/^[a-z0-9-]+$/.test(data?.id || "") ||
        templates[data.id] ||
        !coreRoles.every((key) => data.roles?.[key]?.label)
      )
        throw Error(
          "Expected unique lowercase template ID and core labeled roles (director, consolidator, worker, harness)",
        );
      if (!Array.isArray(data.roleOrder) || !data.roleOrder.length) {
        data.roleOrder = [
          "director",
          "auditor",
          "thinking",
          "consolidator",
          "harness",
          "worker",
        ].filter((k) => Boolean(data.roles?.[k]?.label));
      }
      templates[data.id] = data;
    } catch (error) {
      throw Error(file + ": " + error.message);
    }
  }
  return templates;
}

export function resolveTemplate(
  templates,
  templateId,
  fallbackId = "focused-team",
) {
  if (templateId && templates[templateId]) return templates[templateId];
  if (fallbackId && templates[fallbackId]) return templates[fallbackId];
  if (templates["focused-team"]) return templates["focused-team"];
  const first = Object.values(templates)[0];
  if (!first)
    throw new Error("No team templates found in templates/ directory.");
  return first;
}

function formatModel(cfg) {
  if (!cfg)
    return {
      engine: "Automated",
      model: "No LLM",
      effort: "Deterministic",
      costTier: "0 tokens",
    };
  const effort =
    cfg.options?.effort ||
    cfg.options?.reasoningEffort ||
    cfg.options?.thought_level ||
    "default";
  const provider = cfg.provider || cfg.instanceId || "LLM";
  const niceProvider =
    provider === "anthropic" || provider === "claudeAgent"
      ? "Anthropic"
      : provider === "openai" || provider === "codex"
        ? "OpenAI"
        : provider === "google" || provider === "antigravity"
          ? "Google"
          : provider;
  return {
    engine: niceProvider,
    model: cfg.model || "Configurable",
    effort,
    costTier: cfg.costTier || "Medium",
  };
}

/**
 * Merges a Team Template's role charters with the active workspace config & token profile.
 */
export function buildTeamSpecs(config, template, profileId = null) {
  const pid =
    profileId && config.profiles?.[profileId]
      ? profileId
      : config.defaultProfile || "lean";
  const prof = config.profiles?.[pid] || {
    maxSlices: 1,
    budgets: config.budgets,
    modelOverrides: {},
  };
  const models = {
    ...(config.orchestrator?.models || {}),
    ...(prof.modelOverrides || {}),
  };
  const budgets = { ...(config.budgets || {}), ...(prof.budgets || {}) };
  const r = template.roles || {};

  const auditorAuto = Boolean(config.greaterLoop?.autoTrigger);

  const specs = {
    director: {
      id: "director",
      engine: "Human",
      model: "Human Lead",
      effort: "Creative Control",
      costTier: "0 tokens",
      ...(r.director || {}),
    },
    consolidator: {
      id: "consolidator",
      ...formatModel(models.evaluator),
      budgetKey: "evaluatorRevisions",
      budgetMax: budgets.maxEvaluatorRevisions,
      budgetLabel: "Revision budget",
      ...(r.consolidator || {}),
    },
    worker: {
      id: "worker",
      ...formatModel(models.generator),
      budgetKey: "loopRetries",
      budgetMax: budgets.maxLoopRetries,
      budgetLabel: "Auto-retry budget",
      ...(r.worker || {}),
      isolation: `${r.worker?.isolation || "Isolated worktree"} · max ${prof.maxSlices || 1} branch${(prof.maxSlices || 1) > 1 ? "es" : ""}`,
    },
    harness: {
      id: "harness",
      engine: "Deterministic",
      model: "No LLM (Scripts)",
      effort: "Automated",
      costTier: "0 tokens",
      ...(r.harness || {}),
    },
  };

  if (r.auditor) {
    specs.auditor = {
      id: "auditor",
      ...formatModel(models.auditor),
      ...(r.auditor || {}),
      contextMode: auditorAuto
        ? `Greater loop (every ${config.greaterLoop?.everyInterventions || 10} steers)`
        : r.auditor?.contextMode || "On request only (0 idle tokens)",
    };
  }
  if (r.thinking) {
    specs.thinking = {
      id: "thinking",
      ...formatModel(models.design),
      ...(r.thinking || {}),
    };
  }

  return specs;
}
