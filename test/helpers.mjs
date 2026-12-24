import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadRecipes } from "../src/config.mjs";
import { createServer } from "../src/server.mjs";

export async function setup(t, { env = {}, config = {}, options = {}, legacy } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ats-test-"));
  const repo = path.join(home, "repo");
  const runsDir = path.join(home, "runs");
  fs.mkdirSync(repo);
  fs.mkdirSync(runsDir);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  let n = 0;
  const commit = (file = "src/a.txt", content = `v${++n}`) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
    git("add", "-A");
    git("commit", "-q", "-m", `change ${file}`);
    return git("rev-parse", "HEAD");
  };
  commit("check.js", "process.exit(require('fs').existsSync('broken') ? 1 : 0)");
  if (legacy) fs.writeFileSync(path.join(runsDir, "old.json"), JSON.stringify(legacy));
  const app = createServer({
    port: 0,
    runsDir,
    recipes: loadRecipes(),
    env,
    envFile: path.join(home, ".env.local"),
    config: {
      name: "Test", repoPath: repo, projectId: "p", environmentId: "e",
      builder: { instanceId: "a", model: "claude-opus", options: {} },
      critic: { instanceId: "b", model: "gemini-neon", options: {} },
      checkCommand: "node check.js", checkMode: "cleanCopy", checkMinutes: 1, invariants: ["Stay honest"],
      ...config,
    },
    studioOptions: { timers: false, ...options },
  });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = (human) => async (route, body, expect = 200) => {
    const res = await fetch(base + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", ...(human && { Origin: base }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    const data = JSON.parse(raw);
    if (expect !== null && res.status !== expect && !(expect === 200 && res.status === 201))
      throw new Error(`${route}: ${res.status} ${raw}`);
    if (data && typeof data === "object") Object.defineProperty(data, "bytes", { value: raw.length });
    return data;
  };
  const agent = call(false);
  const lead = call(true);
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise((r) => app.server.close(r));
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const evidence = (name, content = `${name} ${Math.random()}`) => {
    const file = path.join(home, name);
    fs.writeFileSync(file, content);
    return file;
  };
  return { ...app, home, repo, runsDir, git, commit, base, agent, lead, evidence };
}

export const outcomes = [
  { id: "core", title: "Trees respond to a cut", check: "Paired captures show a visible change", falsifier: "The pair looks identical to a new viewer", stage: "core", scope: ["src"] },
  { id: "steady", title: "It holds across seeds", check: "Twenty held-out seeds stay in range", falsifier: "An average hides a collapsed seed", stage: "reliability", scope: ["src", "seeds"] },
];

export async function agreed(ctx, extra = {}) {
  const started = await ctx.agent("/api/runs", {
    title: "Forest", goal: "A forest that visibly responds to the player", threadId: "builder-1", model: "claude-opus", outcomes, ...extra,
  });
  const id = started.runId;
  const run = ctx.studio.get(id);
  await ctx.lead(`/api/runs/${id}/answer`, { decisionId: run.decisions[0].id, choice: "agree" });
  return { id, run, url: `/api/runs/${id}` };
}

export async function settled(run, ms = 20_000) {
  const end = Date.now() + ms;
  while (run.submissions.at(-1).status === "checking") {
    if (Date.now() > end) throw new Error("check never finished");
    await new Promise((r) => setTimeout(r, 25));
  }
  return run.submissions.at(-1);
}

let critics = 0;
export async function judge(ctx, url, run, met = "yes", more = {}) {
  const sub = run.submissions.at(-1);
  const packet = await ctx.agent(`${url}/packet`, { token: sub.token });
  return ctx.agent(`${url}/verdict`, {
    token: sub.token, threadId: `critic-${++critics}`, model: "gemini-neon", approach: "sound",
    biggestProblem: "The sample is small and one view is dark.",
    findings: packet.judge.map((j) => ({
      outcomeId: j.outcomeId, met: typeof met === "string" ? met : met[j.outcomeId],
      observation: "The second capture shows two taller neighbours.",
      triedToBreak: "Compared the unlabelled pair at full size.", artifactIds: j.artifactIds,
    })),
    ...more,
  });
}

export async function submit(ctx, url, run, ids = ["core"], commit = ctx.commit()) {
  const file = ctx.evidence(`shot-${Math.random().toString(36).slice(2)}.txt`);
  await ctx.agent(`${url}/submit`, {
    commit, summary: "Neighbours now grow into the gap.", knownGaps: "Only tested one seed.",
    claims: ids.map((outcomeId) => ({ outcomeId, artifacts: [{ path: file }] })),
  });
  return settled(run);
}
