import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const LOCK_FILENAME = ".workspace.lock";

/**
 * Exclusive filesystem mutex for shared single-instance build/engine/test resources.
 * Guarantees parallel branches or graph runs never collide on a shared build checkout.
 */
export class WorkspaceLock {
  constructor(runsDir) {
    this.lockPath = path.join(runsDir, LOCK_FILENAME);
    fs.mkdirSync(runsDir, { recursive: true });
  }

  status() {
    if (!fs.existsSync(this.lockPath)) return { locked: false, owner: null };
    try {
      const info = JSON.parse(fs.readFileSync(this.lockPath, "utf8"));
      return { locked: true, owner: info };
    } catch {
      return { locked: true, owner: { raw: "corrupt-lock" } };
    }
  }

  async acquire(ownerId, timeoutMs = 10000) {
    const start = Date.now();
    while (true) {
      try {
        const fd = fs.openSync(this.lockPath, "wx");
        const payload = {
          ownerId,
          pid: process.pid,
          acquiredAt: new Date().toISOString(),
        };
        fs.writeFileSync(fd, JSON.stringify(payload, null, 2));
        fs.closeSync(fd);
        return payload;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        if (Date.now() - start > timeoutMs) {
          const cur = this.status();
          throw new Error(
            `Timed out waiting for workspace lock held by ${JSON.stringify(cur.owner)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    }
  }

  release(ownerId) {
    try {
      const cur = this.status();
      if (!cur.locked) return;
      if (ownerId && cur.owner?.ownerId && cur.owner.ownerId !== ownerId)
        return;
      fs.unlinkSync(this.lockPath);
    } catch {
      // ignore if already removed
    }
  }
}

function runShellCommand(command, cwd) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, { cwd, shell: true, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      resolve({
        code: -1,
        stdout,
        stderr: err.message,
        durationMs: Date.now() - startedAt,
      });
    });
    child.on("close", (code) => {
      resolve({
        code: code ?? -1,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

function runGit(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd, shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) =>
      resolve({ code: -1, stdout, stderr: err.message }),
    );
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/**
 * Deterministic Verification Gate (zero LLM tokens).
 * Acquires the WorkspaceLock mutex, validates each candidate slice with the
 * configured `harness.verifyCommand` (or clean simulation in dry-run mode),
 * and emits a structured Checkpoint Manifest for the Independent Evaluator.
 */
export async function runDeterministicGate({
  run,
  slices,
  generatorResults,
  config,
  template,
  workspaceLock,
}) {
  const lockOwner = `${run.id}:det_gate:${Date.now()}`;
  await workspaceLock.acquire(lockOwner);

  try {
    if (run.mode === "dry-run") {
      await new Promise((r) =>
        setTimeout(r, run.options?.fastDryRun ? 20 : 340),
      );
      const scenario = run.options?.dryScenario || "revise-then-pass";
      const shouldHardFail =
        scenario === "hard-fail-then-pass" && run.counters.detGateRuns === 0;

      if (shouldHardFail) {
        return {
          passed: false,
          failedSliceId: slices[0]?.id || "slice-a",
          reason:
            "Deterministic Harness hard failure (simulated): invariant assertion failed on baseline regression check.",
          checks: [
            {
              name: "Core invariant suite",
              passed: false,
              detail: "Simulated assertion failure on matched baseline check",
            },
            {
              name: "Regression suite",
              passed: true,
              detail: "skipped on hard fail",
            },
          ],
          manifest: null,
        };
      }

      const templateChecks = (template?.roles?.harness?.criteria || []).map(
        (c) => ({
          name: c.title,
          passed: true,
          detail: `${c.detail} (preview)`,
        }),
      );

      return {
        passed: true,
        checks: templateChecks.length
          ? templateChecks
          : [
              {
                name: "Deterministic test suite",
                passed: true,
                detail: "All assertions passed (preview)",
              },
              {
                name: "Regression baselines",
                passed: true,
                detail: "All baselines verified (preview)",
              },
            ],
        manifest: {
          generatedAt: new Date().toISOString(),
          mode: "dry-run",
          lockOwner,
          slices: generatorResults.map((r) => ({
            sliceId: r.output.sliceId,
            branch: r.output.branch,
            commitSha: r.output.commitSha,
            metrics: r.output.metrics,
            caveats: r.output.caveats,
          })),
          artifacts: [],
        },
      };
    }

    // LIVE MODE: Runs configured deterministic verification command against config.repoPath
    const repoPath = config.repoPath || process.cwd();
    const verifyCmd = config.harness?.verifyCommand || "";
    const baseBranch = config.orchestrator?.baseBranch || "main";
    const checks = [];
    const sliceManifests = [];
    let hardFail = null;

    for (const gen of generatorResults) {
      const out = gen.output;
      if (!verifyCmd.trim())
        throw Error("Set harness.verifyCommand before live verification.");
      if (!/^[0-9a-f]{40,64}$/i.test(out.commitSha))
        throw Error("Expected a full candidate commit ID");
      const trees = await runGit(
        ["worktree", "list", "--porcelain", "-z"],
        repoPath,
      );
      const entry = trees.stdout
        .split("\0\0")
        .find((block) => block.split("\0").includes("HEAD " + out.commitSha));
      const cwd = entry?.split("\0")[0].slice("worktree ".length);
      if (!cwd || path.resolve(cwd) === path.resolve(repoPath))
        throw Error("Candidate needs its own checked-out worktree");
      const clean = await runGit(["status", "--porcelain"], cwd);
      if (clean.code || clean.stdout.trim())
        throw Error("Commit candidate work before verification");
      const res = await runShellCommand(verifyCmd, cwd);
      const after = await runGit(["rev-parse", "HEAD"], cwd);
      const passed = res.code === 0 && after.stdout.trim() === out.commitSha;
      checks.push({
        name: "Verify " + out.sliceId,
        passed,
        durationMs: res.durationMs,
        detail: (res.stdout || res.stderr).trim().slice(0, 600),
      });
      const diffRes = await runGit(
        ["diff", "--stat", `${baseBranch}...${out.commitSha}`],
        repoPath,
      );
      if (diffRes.code) throw Error("Cannot compare candidate with base");
      sliceManifests.push({
        sliceId: out.sliceId,
        branch: out.branch,
        commitSha: out.commitSha,
        metrics: out.metrics,
        caveats: out.caveats,
        diffStat:
          diffRes.code === 0 ? diffRes.stdout.trim() : "(diff unavailable)",
      });

      if (!passed && !hardFail) {
        hardFail = {
          failedSliceId: out.sliceId,
          reason: `Verification command failed for ${out.sliceId}: ${checks[checks.length - 1].detail.slice(0, 400)}`,
        };
      }
    }

    if (hardFail) {
      return {
        passed: false,
        failedSliceId: hardFail.failedSliceId,
        reason: hardFail.reason,
        checks,
        manifest: null,
      };
    }

    return {
      passed: true,
      checks,
      manifest: {
        generatedAt: new Date().toISOString(),
        mode: "live",
        lockOwner,
        checks,
        slices: sliceManifests,
        artifacts: [],
      },
    };
  } finally {
    workspaceLock.release(lockOwner);
  }
}

/**
 * Safely records abandoned/rejected experiment branches without mutating main checkout.
 */
export async function recordBranchRevert({ run, branches, reason }) {
  return {
    revertedAt: new Date().toISOString(),
    mode: run.mode,
    abandonedBranches: branches,
    reason,
    note: "Candidate branches marked abandoned; main checkout untouched.",
  };
}
