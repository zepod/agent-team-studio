import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { ROOT, VERSION, loadEnv } from "./config.mjs";

loadEnv();
const BASE = (process.env.STUDIO_API_URL || `http://127.0.0.1:${process.env.PORT || 4321}`).replace(/\/+$/, "");

const str = (description) => ({ type: "string", ...(description && { description }) });
const num = (description) => ({ type: "number", description });
const pick = (...values) => ({ type: "string", enum: values });
const arr = (items, description) => ({ type: "array", items, ...(description && { description }) });
const obj = (properties, required = []) => ({ type: "object", properties, ...(required.length && { required }) });
const tool = (name, description, properties, required = []) => ({ name, description, inputSchema: obj(properties, required) });
const runId = str();
const me = { threadId: str("This T3 thread's ID"), model: str("Your model name") };
const outcome = obj(
  {
    id: str(),
    stage: pick("core", "reliability", "polish"),
    title: str("The result in the lead's words"),
    check: str("How anyone can see that it is true"),
    falsifier: str("What would show it only looks done"),
    judgedBy: { ...pick("critic", "check"), description: "check: the agreed command alone settles it. Not for core." },
    scope: arr(str(), "Files or folders that can affect it. Later changes outside them keep its proof."),
  },
  ["title", "check", "falsifier"],
);

export const TOOLS = [
  tool("studio_start", "Start a run. work: agreed outcomes, Studio's checks and an independent critic. lab: explore with the lead when the answer is not known yet. Not for quick edits. The calling thread becomes the builder or researcher.", {
    title: str(),
    goal: str("What the lead wants, in their terms"),
    mode: pick("work", "lab"),
    labCommand: str("lab: command Studio runs at each checkpoint"),
    recipe: pick("general", "game-dev", "software-engineering", "research-simulation"),
    team: { ...pick("reviewed", "solo"), description: "solo: the lead judges the evidence instead of a critic" },
    outcomes: arr(outcome, "1 to 6. Can come later through studio_outcomes."),
    checkCommand: str("Command Studio runs on each submitted commit"),
    repoPath: str(),
    ...me,
  }, ["title", "goal"]),
  tool("studio_next", "Builder: check in and get the one next action, plus messages from the lead. Call when you start, when woken and after finishing a step. Do not poll.", {
    runId, ...me,
    doing: str("What you are doing now, one line"),
    expectMinutes: num("Set before long quiet work so you are not nudged"),
    waitSeconds: num("Up to 50: return early when something changes"),
  }, ["runId"]),
  tool("studio_status", "Compact view of a run, or the list of runs without runId.", { runId }),
  tool("studio_outcomes", "Propose what counts as done. The lead agrees it. Later changes need a reason and their approval.", {
    runId, outcomes: arr(outcome), checkCommand: str(), reason: str("Required once agreed"),
  }, ["runId", "outcomes"]),
  tool("studio_task", "Add or update a task. One active build task. Up to three active read-only scouts, which may run in parallel.", {
    runId, id: str("Omit to add"), title: str(), kind: pick("build", "scout"), status: pick("next", "active", "done", "parked"),
    doneWhen: str("Required to add"), outcomeIds: arr(str(), "Required for build tasks"), dependsOn: arr(str()), note: str(),
    threadId: str("Scout's thread, if any"), model: str("Scout's model"),
  }, ["runId"]),
  tool("studio_submit", "Submit committed work as evidence. Studio freezes the files, runs the agreed check on that commit and starts a fresh critic.", {
    runId,
    commit: str(),
    worktree: str("Your worktree path, if not the main checkout"),
    claims: arr(obj({
      outcomeId: str(),
      artifacts: arr(obj({ path: str(), caption: str("What it shows") }, ["path"]), "Files that show the result: captures, logs, reports"),
    }, ["outcomeId", "artifacts"])),
    summary: str("For the lead. The critic does not see it."),
    knownGaps: str("What is weak, untested or missing. The critic sees this."),
  }, ["runId", "commit", "claims", "summary", "knownGaps"]),
  tool("studio_packet", "Critic or reviewer: get what to judge.", { runId, token: str() }, ["runId", "token"]),
  tool("studio_verdict", "Critic: give one finding per outcome. Studio decides what that proves.", {
    runId, token: str(), ...me,
    findings: arr(obj({
      outcomeId: str(),
      met: pick("yes", "no", "unclear"),
      observation: str("What you saw"),
      triedToBreak: str("How you tested the falsifier"),
      artifactIds: arr(str()),
    }, ["outcomeId", "met", "observation", "triedToBreak"])),
    approach: { ...pick("sound", "doubtful"), description: "doubtful: more patches will not get there" },
    biggestProblem: str("Leave out if everything held up and the approach is sound"),
  }, ["runId", "token", "model", "findings", "approach"]),
  tool("studio_note", "Lab: write to the notebook. Fields by kind: focus now,doneWhen,unlocks | criteria criteria | checker command | reference title,source,supports,type,numbers,files | rule name,purpose,status,ablation,reason | candidate name,idea,status,why | finding title,measured,basis | said topic,decision,why,quote,promise,replaces | lens id,check,badExample | response findingId,answer,detail,commit. id updates.", {
    runId, kind: pick("focus", "criteria", "checker", "reference", "rule", "candidate", "finding", "said", "lens", "response"), id: str(),
    ...Object.fromEntries("now doneWhen unlocks command title source supports type name purpose status ablation reason idea why measured basis changes topic decision quote promise replaces check badExample findingId answer detail commit".split(" ").map((k) => [k, str()])),
    criteria: arr(obj({ name: str(), question: str() })), numbers: arr(obj({ name: str(), value: str() })), files: arr(str()),
  }, ["runId", "kind"]),
  tool("studio_checkpoint", "Lab: Studio runs the lab check on a clean copy of this commit and keeps the result.", {
    runId, commit: str(), worktree: str(), note: str("What changed and what you expect"),
  }, ["runId", "commit", "note"]),
  tool("studio_compare", "Lab: show the lead two to four variants blind, same pictures for each. Their pick and reason come back as a check to build.", {
    runId, question: str(), same: str("What is identical: seeds, camera"),
    variants: arr(obj({ name: str(), images: arr(str()), score: str() }, ["name", "images"])), checksPrefer: str("Variant the checks rank best"),
  }, ["runId", "question", "same", "variants"]),
  tool("studio_milestone", "Lab: ask for review when the focus is met. Fresh reviewers from other model families read it.", {
    runId, commit: str(), title: str(), nextStep: str(), claims: arr(str()), knownGaps: str(),
  }, ["runId", "commit", "title", "nextStep", "claims", "knownGaps"]),
  tool("studio_review", "Lab reviewer: give your review once.", {
    runId, token: str(), ...me, ready: pick("yes", "with_fixes", "no"), approach: pick("sound", "doubtful"), summary: str(),
    findings: arr(obj({ title: str(), kind: pick("bug", "overclaim", "gap", "doubt", "suggestion"), severity: pick("high", "medium", "low"), detail: str(), evidence: str() }, ["title", "kind", "detail"])),
  }, ["runId", "token", "ready", "approach", "summary"]),
  tool("studio_ask", "Ask the lead for a decision only they can make. Not for facts you can look up.", {
    runId, question: str(), why: str("What you found and the tradeoff"),
    options: arr(obj({ id: str(), label: str(), effect: str("What happens if they choose it") }, ["id", "label", "effect"])),
    recommended: str("Option ID"), blocking: { type: "boolean", description: "Default true" },
  }, ["runId", "question", "why", "options", "recommended"]),
  tool("studio_relay", "Pass on the lead's chat answer to a question or to the proposed outcomes. They see it as relayed and can take it back. Verdicts and acceptance need their own click in Studio.", {
    runId, decisionId: str(), choice: str("Option ID"), quote: str("Their exact words"), note: str(),
  }, ["runId", "decisionId", "choice", "quote"]),
  tool("studio_report", "Tell the lead something that changed, in one to three plain sentences.", {
    runId, text: str(), replyTo: str("Message ID you are answering"),
  }, ["runId", "text"]),
  tool("studio_risk", "Record or update a risk and what you will do about it.", {
    runId, id: str("Omit to add"), title: str(), plan: str(), status: pick("open", "watching", "resolved"), resolution: str(),
  }, ["runId"]),
  tool("studio_pause", "Stop the team. Only the lead can resume.", { runId, reason: str() }, ["runId", "reason"]),
  tool("studio_draft", "Draft thread only: put the text the lead agreed into its Studio field. Decides nothing.", {
    draftId: str(), token: str(), text: str(), title: str(),
  }, ["draftId", "token", "text"]),
  tool("studio_outbox", "Only for the T3 dispatcher, or when studio_next tells you to confirm a critic launch.", {
    action: pick("claim", "done", "failed"), key: str("Dispatcher key"), runId, itemId: str(), threadId: str("New thread's ID"), link: str(), error: str(),
  }, ["action"]),
];

const pathOf = (args, action) => {
  if (!args.runId) throw new Error("runId is required. Call studio_status to list runs.");
  return `/api/runs/${encodeURIComponent(args.runId)}${action ? `/${action}` : ""}`;
};

/** Studio's server is the only thing that writes runs, so start it rather than work around it. */
async function wakeServer() {
  if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(BASE) || process.env.STUDIO_AUTOSTART === "0") return false;
  spawn(process.execPath, [path.join(ROOT, "src", "server.mjs")], {
    cwd: ROOT, detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, PORT: new URL(BASE).port },
  }).unref();
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await fetch(`${BASE}/api/config`).then((r) => r.ok, () => false)) return true;
  }
  return false;
}

async function request(method, route, body) {
  const send = () =>
    fetch(BASE + route, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(process.env.STUDIO_ACCESS_TOKEN && { Authorization: `Bearer ${process.env.STUDIO_ACCESS_TOKEN}` }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
  let res;
  try {
    res = await send();
  } catch (error) {
    if (error.cause?.code !== "ECONNREFUSED" || !(await wakeServer()))
      throw new Error(`Studio is not answering at ${BASE}. Start it with "npm start" in ${ROOT}. Nothing was saved.`);
    res = await send();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Studio answered ${res.status}`);
  return data;
}

export async function callTool(name, args = {}) {
  const { runId: id, ...body } = args;
  switch (name) {
    case "studio_start":
      return { ...(await request("POST", "/api/runs", body)), open: BASE };
    case "studio_status":
      if (id) return request("GET", pathOf(args, "brief"));
      return {
        open: BASE,
        runs: (await request("GET", "/api/runs")).runs
          .filter((r) => !r.legacy && !r.settled)
          .map((r) => ({ runId: r.id, title: r.title, status: r.status, now: r.headline.title, ...(r.mode === "lab" ? { mode: "lab" } : { proven: `${r.proven}/${r.outcomes}` }) })),
      };
    case "studio_draft":
      return request("POST", "/api/drafts/fill", args);
    case "studio_relay":
      return request("POST", pathOf(args, "answer"), body);
    case "studio_outbox":
      if (args.action === "claim") return request("POST", "/api/outbox/claim", { key: args.key });
      return request("POST", pathOf(args, "outbox-done"), { ...body, ok: args.action === "done" });
    default: {
      if (!TOOLS.some((t) => t.name === name)) throw new Error(`Unknown tool: ${name}`);
      return request("POST", pathOf(args, name.replace("studio_", "")), body);
    }
  }
}

async function handle(message) {
  const { id, method, params = {} } = message;
  const reply = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  if (id === undefined) return;
  if (method === "initialize")
    return reply({
      protocolVersion: params.protocolVersion || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "agent-team-studio", version: VERSION },
      instructions: "One builder edits. Studio runs the agreed check. A fresh critic judges. The lead decides. Follow the next field of each reply.",
    });
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools: TOOLS });
  if (method === "tools/call") {
    try {
      const out = await callTool(params.name, params.arguments || {});
      return reply({ content: [{ type: "text", text: JSON.stringify(out) }] });
    } catch (error) {
      return reply({ content: [{ type: "text", text: error.message }], isError: true });
    }
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } })}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
    }
    handle(message).catch((error) => console.error(error));
  });
