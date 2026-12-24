import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ENV_FILE = path.join(ROOT, ".env.local");
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

export const readJson = (file) =>
  JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));

export function loadEnv(file = ENV_FILE, env = process.env) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (match && !env[match[1]]) env[match[1]] = match[2].trim();
  }
}

function model(value) {
  if (!value?.model) return null;
  return {
    instanceId: value.instanceId || value.provider || "",
    model: value.model,
    options: value.options || {},
  };
}

/** Reads the workspace file. The older generator/evaluator/harness names still work. */
export function loadConfig(file = null) {
  const local = path.join(ROOT, "config", "workspace.local.json");
  const target =
    file ||
    process.env.STUDIO_CONFIG ||
    (fs.existsSync(local) ? local : path.join(ROOT, "config", "workspace.json"));
  const raw = readJson(target);
  const orchestrator = raw.orchestrator || {};
  const models = orchestrator.models || {};
  return {
    name: raw.name || "Workspace",
    repoPath: path.resolve(ROOT, raw.repoPath || "."),
    projectId: orchestrator.projectId || "",
    environmentId: orchestrator.environmentId || "",
    builder: model(models.builder || models.generator),
    critic: model(models.critic || models.evaluator),
    // Lab milestones: one reviewer per model, each with its own lens. Empty means the critic's model.
    reviewers: (models.reviewers || []).map(model).filter(Boolean),
    labCommand: raw.lab?.command || "",
    checkCommand: raw.check?.command ?? raw.harness?.verifyCommand ?? "",
    checkMode: raw.check?.mode === "inPlace" ? "inPlace" : "cleanCopy",
    checkInclude: raw.check?.include || [],
    checkMinutes: Number(raw.check?.timeoutMinutes) || 30,
    invariants: raw.invariants || raw.harness?.invariants || [],
  };
}

export function loadRecipes(dir = path.join(ROOT, "templates")) {
  const recipes = {};
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const recipe = readJson(path.join(dir, name));
    recipes[recipe.id] = recipe;
  }
  return recipes;
}
