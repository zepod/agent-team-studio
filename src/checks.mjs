import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Something the caller can fix, as opposed to a fault in Studio. */
const bad = (message) => Object.assign(new Error(message), { status: 400 });

const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;

export function git(cwd, args, { env, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ...env } },
      (error, stdout, stderr) =>
        error
          ? reject(new Error(`git ${args[0]} failed: ${(stderr || error.message).trim().slice(0, 400)}`))
          : resolve(stdout.trimEnd()),
    );
  });
}

export function headOf(dir) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

const TEST_FILES = /(^|\/)(tests?|specs?|__tests__|\.github)\/|[._-](test|spec)s?\.[^/]+$|(^|\/)(test_[^/]+|conftest\.py|package\.json|pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini|cargo\.toml|makefile|justfile|go\.mod|(jest|vitest|playwright)\.config\.[^/]+|[^/]+\.(csproj|sln|props|targets))$/i;

/** Changed files that can alter what the check does: files it names, their folders, and tests or build settings. */
export function touchedByCommand(files, command = "") {
  const named = command.replaceAll("\\", "/").match(/[\w./-]+/g)?.filter((t) => /[./]/.test(t) && !t.startsWith("-") && !/^\.*$/.test(t)) || [];
  const scope = named.flatMap((t) => (t.includes("/") ? [t, t.slice(0, t.lastIndexOf("/"))] : [t])).filter(Boolean);
  return files.filter((f) => TEST_FILES.test(f) || (scope.length && inScope(f, scope)));
}

export async function isRepo(dir) {
  return git(dir, ["rev-parse", "--git-dir"]).then(() => true, () => false);
}

export async function resolveCommit(repo, ref) {
  if (!/^[A-Za-z0-9._\/-]{4,200}$/.test(ref || "") || ref.startsWith("-"))
    throw bad("commit must be a commit ID or branch name");
  return git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => {
    throw bad(`Commit ${ref} does not exist in ${repo}. Commit your work first.`);
  });
}

/** Files that differ between two commits, or null when git cannot say. */
export async function changedFiles(repo, from, to) {
  if (from === to) return [];
  try {
    const out = await git(repo, ["-c", "core.quotepath=off", "diff", "--name-only", "--no-renames", from, to]);
    return out ? out.split("\n") : [];
  } catch {
    return null;
  }
}

export const diffStat = (repo, from, to) =>
  git(repo, ["diff", "--shortstat", from, to]).then((s) => s.trim(), () => "");

/** A scope entry is a folder or file path, with * allowed inside a name and ** across folders. */
export function inScope(file, scope) {
  return scope.some((entry) => {
    const clean = entry.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean) return true;
    const pattern = clean
      .split(/(\*\*|\*)/)
      .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
      .join("");
    return new RegExp(`^${pattern}(/|$)`, "i").test(file);
  });
}

async function allowedRoots(repo) {
  const roots = [repo, os.tmpdir()];
  try {
    for (const line of (await git(repo, ["worktree", "list", "--porcelain"])).split("\n"))
      if (line.startsWith("worktree ")) roots.push(line.slice(9));
  } catch {}
  return roots.flatMap((root) => {
    try {
      return [fs.realpathSync.native(root)];
    } catch {
      return [];
    }
  });
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

const SENSITIVE = /(^|[\\/])(\.env(\..*)?|\.git|\.ssh|\.aws|\.npmrc|\.netrc|credentials[^\\/]*|.*\.local\.json|id_(rsa|dsa|ecdsa|ed25519).*|.*\.(pem|key|pfx|keystore))([\\/]|$)/i;

/** Copies evidence into the run so later edits cannot change what was judged. */
export async function snapshot(repo, given, evidenceDir) {
  const roots = await allowedRoots(repo);
  const asked = path.resolve(repo, given);
  let real;
  try {
    real = fs.realpathSync.native(asked);
  } catch {
    throw bad(`Evidence file not found: ${given}`);
  }
  const stat = fs.statSync(real);
  const inside = roots.some((root) => {
    const rel = path.relative(root, real);
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
  if (!inside) throw bad(`Evidence must be inside the project, one of its worktrees, or the temp folder: ${given}`);
  if (SENSITIVE.test(real)) throw bad(`That looks like a secret or Git file, so it was not copied: ${given}`);
  if (!stat.isFile()) throw bad(`Evidence must be a file, not a folder: ${given}`);
  if (!stat.size) throw bad(`Evidence file is empty: ${given}`);
  if (stat.size > MAX_ARTIFACT_BYTES) throw bad(`Evidence file is over 100 MB: ${given}`);
  return freeze(real, evidenceDir);
}

/** Copies one file into the evidence folder under its hash. The caller has checked it may. */
export async function freeze(real, evidenceDir) {
  const stat = fs.statSync(real);
  fs.mkdirSync(evidenceDir, { recursive: true });
  const ext = path.extname(real).toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 10);
  const temp = path.join(evidenceDir, `.${crypto.randomUUID()}.tmp`);
  fs.copyFileSync(real, temp);
  const sha = await hashFile(temp);
  const file = sha.slice(0, 16) + ext;
  const target = path.join(evidenceDir, file);
  if (fs.existsSync(target)) fs.rmSync(temp);
  else fs.renameSync(temp, target);
  return { id: sha.slice(0, 16), file, name: path.basename(real), bytes: stat.size, sha };
}

function killTree(child) {
  if (process.platform === "win32")
    execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => {});
  else
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
}

export function runCommand(command, cwd, timeoutMs, env = process.env, extra = {}) {
  return new Promise((resolve) => {
    // The command runs project code. It must not inherit Studio's or the bridge's credentials.
    const safeEnv = Object.fromEntries(
      Object.entries(env).filter(([key]) => !/^(STUDIO_|T3_ACP_)/i.test(key)),
    );
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...safeEnv, ...extra, CI: "1" },
    });
    let output = "";
    let timedOut = false;
    const collect = (chunk) => (output = (output + chunk).slice(-24_000));
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, output: error.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
  });
}

/**
 * Runs the agreed command against the exact commit. "blocked" means Studio could not
 * run it at all, which is different from the work failing.
 */
export async function verify({ repo, commit, command, mode = "cleanCopy", worktree, minutes = 30, include = [], env = {} }) {
  const started = Date.now();
  const finish = (status, output, code = null) => ({
    status,
    command,
    code,
    tail: String(output || "").trim().slice(-1800),
    seconds: Math.round((Date.now() - started) / 1000),
    at: new Date().toISOString(),
  });
  if (!command) return { ...finish("none", ""), command: "" };
  let dir;
  let copy = null;
  try {
    if (!commit) {
      dir = repo;
    } else if (mode === "inPlace") {
      dir = worktree || repo;
      if ((await git(dir, ["rev-parse", "HEAD"])) !== commit)
        return finish("blocked", `${dir} is not on the submitted commit.`);
      if (await git(dir, ["status", "--porcelain", "--untracked-files=no"]))
        return finish("blocked", `${dir} has uncommitted changes, so the result would not describe the commit.`);
    } else {
      copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "studio-check-")), "copy");
      await git(repo, ["worktree", "add", "--detach", "--force", copy, commit], {
        env: { GIT_LFS_SKIP_SMUDGE: "1" },
        timeout: 600_000,
      });
      dir = copy;
      // Declared inputs that Git does not hold, such as exported data.
      for (const file of include) {
        const from = path.resolve(repo, file);
        const to = path.resolve(copy, file);
        if (path.relative(copy, to).startsWith("..")) return finish("blocked", `check.include must stay inside the project: ${file}`);
        if (!fs.existsSync(from)) return finish("blocked", `The check needs ${file}, which is missing from ${repo}.`);
        fs.cpSync(from, to, { recursive: true });
      }
    }
    // Lab checks get their own STUDIO_LAB_ paths, which the credential filter would otherwise drop.
    const result = await runCommand(command, dir, minutes * 60_000, process.env, env);
    if (result.timedOut) return finish("blocked", `${result.output}\nStopped after ${minutes} minutes.`);
    if (result.code === null) return finish("blocked", result.output);
    return finish(result.code === 0 ? "passed" : "failed", result.output, result.code);
  } catch (error) {
    return finish("blocked", error.message);
  } finally {
    if (copy) {
      await git(repo, ["worktree", "remove", "--force", copy]).catch(() => {});
      fs.rm(path.dirname(copy), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, () => {});
    }
  }
}
