import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it as test } from "node:test";
import { loadConfig, settingsFor } from "../src/config.mjs";
import { outcomes, setup, settled } from "./helpers.mjs";

describe("projects", () => {
  test("the workspace file reads projects that inherit only the environment and models", async (t) => {
    const ctx = await setup(t);
    const file = path.join(ctx.home, "workspace.json");
    fs.writeFileSync(file, JSON.stringify({
      name: "Forest", repoPath: ctx.repo,
      orchestrator: { projectId: "forest", environmentId: "env", models: { generator: { instanceId: "claudeAgent", model: "claude-opus" }, evaluator: { instanceId: "antigravity", model: "gemini-neon" } } },
      harness: { verifyCommand: "dotnet build", invariants: ["One step is one season"] },
      projects: [{ name: "Reader", repoPath: path.join(ctx.home, "reader"), orchestrator: { projectId: "reader" }, check: { command: "gradlew test" }, invariants: ["British English"] }],
    }));
    const config = loadConfig(file);
    const reader = settingsFor(config, path.join(ctx.home, "reader"));
    assert.equal(reader.name, "Reader");
    assert.equal(reader.projectId, "reader");
    assert.equal(reader.environmentId, "env");
    assert.equal(reader.builder.model, "claude-opus");
    assert.equal(reader.critic.model, "gemini-neon");
    assert.equal(reader.checkCommand, "gradlew test");
    assert.deepEqual(reader.invariants, ["British English"]);
    assert.equal(settingsFor(config, ctx.repo), config, "the workspace's own folder keeps the workspace");
    assert.equal(settingsFor(config, path.join(ctx.home, "elsewhere")), config);
  });

  test("a run in a project folder uses that project's check, rules, models and T3 project", async (t) => {
    const ctx = await setup(t);
    const other = path.join(ctx.home, "reader");
    fs.mkdirSync(other);
    const git = (...args) => execFileSync("git", args, { cwd: other, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    fs.writeFileSync(path.join(other, "ok.js"), "process.exit(0)");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    ctx.studio.config.projects = [{
      ...ctx.studio.config, name: "Reader", repoPath: other, projectId: "reader-project",
      critic: { instanceId: "antigravity", model: "gemini-4-neon", options: {} },
      checkCommand: "node ok.js", invariants: ["British English"], projects: undefined,
    }];

    const started = await ctx.agent("/api/runs", { title: "Reader", goal: "A reader that Albert can play-test", threadId: "b-1", model: "claude-opus", repoPath: other, outcomes });
    const run = ctx.studio.get(started.runId);
    assert.equal(run.checkCommand, "node ok.js");
    assert.ok(run.invariants.includes("British English"));
    assert.ok(!run.invariants.includes("Stay honest"), "the workspace's rules stay with the workspace");
    const brief = run.decisions.find((d) => d.status === "open");
    await ctx.lead(`/api/runs/${run.id}/answer`, { decisionId: brief.id, choice: "agree" });
    assert.equal(run.status, "running");

    fs.writeFileSync(path.join(other, "reader.txt"), "chapter one");
    git("add", "-A");
    git("commit", "-q", "-m", "chapter");
    const shot = path.join(other, "shot.txt");
    fs.writeFileSync(shot, "evidence");
    await ctx.agent(`/api/runs/${run.id}/submit`, {
      commit: git("rev-parse", "HEAD"), summary: "First chapter.", knownGaps: "None yet.",
      claims: [{ outcomeId: "core", artifacts: [{ path: shot }] }],
    });
    const sub = await settled(run);
    assert.equal(sub.check.status, "passed");
    const launch = run.outbox.find((i) => i.kind === "launch_critic");
    assert.equal(launch.args.projectId, "reader-project");
    assert.equal(launch.args.modelSelection.model, "gemini-4-neon");
  });
});
