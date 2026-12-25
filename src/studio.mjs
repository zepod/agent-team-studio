import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import * as checks from "./checks.mjs";
import { callT3, hasBridge } from "./bridge.mjs";
import { readJson, settingsFor } from "./config.mjs";
import { legacyRun } from "./legacy.mjs";
import { builderPrompt, criticPrompt, draftPrompt, explorePrompt, researcherPrompt, wake } from "./prompts.mjs";
import { LAB_KINDS, installLab, newLab } from "./lab.mjs";

export const STAGES = ["core", "reliability", "polish"];
const MINUTE = 60_000;
const LEASE = 3 * MINUTE;
const QUIET = 30 * MINUTE;
const CRITIC_QUIET = 40 * MINUTE;
const WAKE_DELAY = 15_000;
const MAX_SCOUTS = 3;
const NO_PROGRESS = 2;
const FINISHED = "This run is finished. The lead can start a different approach in Studio to reopen it.";
/** What an agent may pass on from chat. Verdicts, acceptance and looser limits need the lead's own click. */
/** Errors that mean T3 itself is out of reach, not that one call was refused. */
const BRIDGE_DOWN = /unauthori[sz]ed|\b40[13]\b|expired|credential|bridge is not available|not recognized|ECONN|ENOENT|fetch failed/i;
const RELAYABLE = new Set(["brief", "question"]);
/** Drafts live outside any run, so a new goal can have one too. Run IDs always end in "-hex". */
export const DRAFTS = "drafts";
const DRAFT_FIELDS = {
  tell: { label: "Message to the builder", max: 3000, run: true },
  note: { label: "Note on a decision", max: 2000, run: true },
  explore: { label: "Idea to explore", max: 3000, run: true },
  fresh: { label: "Why to start a different approach", max: 500, run: true },
  goal: { label: "New goal", max: 4000, run: false },
};

export class StudioError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
const fail = (message, status) => {
  throw new StudioError(message, status);
};
const now = () => new Date().toISOString();
const age = (at) => (at ? Date.now() - Date.parse(at) : Infinity);
const uid = (prefix) => `${prefix}-${crypto.randomBytes(5).toString("hex")}`;
const short = (commit) => (commit ? commit.slice(0, 7) : "no commit");
const list = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]);

function text(value, name, { min = 1, max = 600 } = {}) {
  const out = typeof value === "string" ? value.trim() : "";
  if (out.length < min) fail(min > 1 ? `${name} needs at least ${min} characters` : `${name} is required`);
  if (out.length > max) fail(`${name} is ${out.length} characters. Keep it under ${max}.`);
  return out;
}
const maybe = (value, name, max) => (value == null || value === "" ? "" : text(value, name, { max }));
const oneOf = (value, options, name) =>
  options.includes(value) ? value : fail(`${name} must be one of: ${options.join(", ")}`);

export function modelFamily(model = "") {
  const name = model.toLowerCase();
  const known = [
    [/claude|opus|sonnet|haiku|fable/, "Claude"],
    [/gemini|neon|gemma/, "Gemini"],
    [/gpt|codex|astra|\bo[1-9]/, "GPT"],
    [/grok/, "Grok"],
    [/llama/, "Llama"],
    [/qwen/, "Qwen"],
    [/mistral|codestral/, "Mistral"],
    [/deepseek/, "DeepSeek"],
  ];
  return known.find(([re]) => re.test(name))?.[1] || name.split(/[\s/:-]/)[0] || "unknown";
}

const threadIdOf = (value) => {
  const id = maybe(value, "threadId", 300);
  return id.startsWith("t3-thread://") ? decodeURIComponent(id.split("/").slice(4).join("/")) : id;
};

/** Makes target equal to source while keeping the objects others may hold, matched by id. */
function mend(target, source) {
  const both = (a, b) => a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b);
  if (Array.isArray(target)) {
    const known = new Map(target.filter((x) => x?.id).map((x) => [x.id, x]));
    const items = source.map((x) => (both(known.get(x?.id), x) ? mend(known.get(x.id), x) : x));
    target.splice(0, target.length, ...items);
    return target;
  }
  for (const key of Object.keys(target)) if (!(key in source)) delete target[key];
  for (const [key, value] of Object.entries(source)) target[key] = both(target[key], value) ? mend(target[key], value) : value;
  return target;
}

export class Studio extends EventEmitter {
  constructor({ config, recipes = {}, runsDir, env = process.env, call = callT3, timers = true }) {
    super();
    Object.assign(this, { config, recipes, runsDir, env, call });
    this.runs = new Map();
    this.queues = new Map();
    this.waiters = new Set();
    this.sleep = { armed: false, note: "" };
    this.problems = [];
    fs.mkdirSync(runsDir, { recursive: true });
    this.desk = this.loadDesk();
    this.load();
    this.recover();
    if (timers) {
      this.timer = setInterval(() => this.tick().catch((e) => console.error(e)), 5000);
      this.timer.unref();
    }
  }

  close() {
    clearInterval(this.timer);
    for (const done of [...this.waiters]) done();
  }

  // Storage. This process is the only writer.

  load() {
    for (const entry of fs.readdirSync(this.runsDir, { withFileTypes: true })) {
      try {
        if (entry.isDirectory()) {
          const file = path.join(this.runsDir, entry.name, "run.json");
          if (entry.name !== "archive" && fs.existsSync(file)) {
            const run = readJson(file);
            if (run.schema === 2) this.runs.set(run.id, run);
          }
        } else if (entry.name.endsWith(".json") && !entry.name.startsWith(".")) {
          const run = legacyRun(readJson(path.join(this.runsDir, entry.name)), entry.name);
          if (run) this.runs.set(run.id, run);
        }
      } catch (error) {
        this.problems.push(`${entry.name} could not be read: ${error.message}`);
      }
    }
  }

  dir(run) {
    return path.join(this.runsDir, run.id);
  }

  save(run) {
    run.updatedAt = now();
    this.store(run);
    this.emit("run", { id: run.id });
    for (const done of [...this.waiters]) done(run.id);
  }

  store(run) {
    const desk = run === this.desk;
    if (!desk) fs.mkdirSync(this.dir(run), { recursive: true });
    const file = desk ? this.deskFile() : path.join(this.dir(run), "run.json");
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(run, null, 1));
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        break;
      } catch (error) {
        // Antivirus and indexers briefly lock files on Windows.
        if (attempt >= 5) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
      }
    }
  }

  /** A call that fails leaves no trace: the run goes back to what was last saved. */
  guard(id, work) {
    const undo = (error) => {
      const run = this.holder(id);
      const file = run === this.desk ? this.deskFile() : run && !run.legacy && path.join(this.dir(run), "run.json");
      if (file && fs.existsSync(file)) mend(run, readJson(file));
      throw error;
    };
    try {
      const result = work();
      return result instanceof Promise ? result.catch(undo) : result;
    } catch (error) {
      return undo(error);
    }
  }

  /** Serialises changes that wait on Git or the disk, per run. */
  exclusive(id, change) {
    const work = () => this.guard(id, change);
    const next = (this.queues.get(id) || Promise.resolve()).then(work, work);
    this.queues.set(id, next.catch(() => {}));
    return next;
  }

  /** A restart loses running checks, so start them again. */
  recover() {
    for (const run of this.runs.values()) {
      if (run.legacy) continue;
      const sub = this.current(run);
      if (sub?.status === "checking") setImmediate(() => this.runCheck(run, sub));
      const cp = run.lab?.checkpoints.at(-1);
      if (cp?.status === "checking") setImmediate(() => this.runLabCheck(run, cp));
    }
  }

  /** Whatever owns an outbox: a run, or the draft desk. */
  holder(id) {
    return id === DRAFTS ? this.desk : this.runs.get(id);
  }

  get(id) {
    const run = this.runs.get(id);
    return run || fail(`No run called ${id}. Call studio_status without a runId to list them.`, 404);
  }

  live(id) {
    const run = this.get(id);
    if (run.legacy) fail("This run was made by an older Studio and is a read-only record.", 409);
    if (run.settled) fail("This run is put away. The lead can reopen it in Studio.", 409);
    return run;
  }

  event(run, type, message, by = "studio", extra = {}) {
    run.events.push({ id: uid("e"), at: now(), type, text: message, by, ...extra });
    if (run.events.length > 400) run.events.splice(0, run.events.length - 400);
  }

  needHuman(actor) {
    if (actor !== "human")
      fail("Only the lead can do this, in Studio. If they told you in chat, pass their words to studio_relay.", 403);
  }

  // Small lookups

  current(run) {
    return run.submissions.at(-1) || null;
  }
  outcome(run, id) {
    return run.outcomes.find((o) => o.id === id) || fail(`No outcome called ${id}. Known: ${run.outcomes.map((o) => o.id).join(", ") || "none"}`);
  }
  builder(run) {
    return run.members.find((m) => m.role === "builder" && !m.leftAt);
  }
  openDecisions(run) {
    return run.decisions.filter((d) => d.status === "open");
  }
  blocking(run) {
    return this.openDecisions(run).find((d) => d.blocking);
  }
  attempt(run) {
    return run.attempts.at(-1);
  }

  earlier(run, stage) {
    return run.outcomes.filter((o) => STAGES.indexOf(o.stage) < STAGES.indexOf(stage));
  }

  /** A stage opens when every earlier outcome is proven. A missing core outcome keeps it shut. */
  stageOpen(run, stage) {
    const earlier = this.earlier(run, stage);
    return stage === "core" || (earlier.some((o) => o.stage === "core") && earlier.every((o) => o.status === "proven"));
  }

  /** Earlier outcomes still missing from a slice of work. Doing them together is fine. */
  missing(run, ids, stale = new Map()) {
    for (const id of ids)
      for (const o of this.earlier(run, this.outcome(run, id).stage))
        if ((o.status !== "proven" || stale.has(o.id)) && !ids.includes(o.id)) return o;
    return null;
  }

  // Starting and agreeing

  start(input, actor) {
    const recipeId = input.recipe || "general";
    const recipe = this.recipes[recipeId] || fail(`Unknown recipe. Use one of: ${Object.keys(this.recipes).join(", ")}`);
    const title = text(input.title, "title", { max: 100 });
    const goal = text(input.goal, "goal", { min: 15, max: 4000 });
    const lab = input.mode === "lab";
    if (lab && input.outcomes) fail("A lab has no outcomes. It agrees a focus and criteria as it goes.");
    const repoPath = path.resolve(maybe(input.repoPath, "repoPath", 400) || this.config.repoPath);
    const settings = settingsFor(this.config, repoPath);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "run";
    const run = {
      schema: 2,
      id: `${slug}-${crypto.randomBytes(3).toString("hex")}`,
      title,
      goal,
      recipe: recipeId,
      team: input.team === "solo" ? "solo" : "reviewed",
      repoPath,
      checkCommand: settings.checkCommand || "",
      invariants: [...new Set([...(recipe.invariants || []), ...settings.invariants])],
      status: "agreeing",
      settled: false,
      createdAt: now(),
      createdBy: actor,
      agreedAt: null,
      members: [],
      outcomes: [],
      tasks: [],
      submissions: [],
      reviews: [],
      decisions: [],
      messages: [],
      risks: [],
      reports: [],
      attempts: [{ n: 1, startedAt: now(), proven: [], dry: 0 }],
      outbox: [],
      events: [],
      limits: { rounds: 8 },
    };
    if (lab) Object.assign(run, { mode: "lab", team: "lab", lab: newLab(), status: "running", agreedAt: now() });
    if (!fs.existsSync(run.repoPath)) fail(`Project folder not found: ${run.repoPath}`);
    run.baseCommit = checks.headOf(run.repoPath);
    this.runs.set(run.id, run);
    this.event(run, "started", lab ? "Lab opened" : "Goal set", actor === "human" ? "lead" : "builder");
    if (actor === "human") this.launchBuilder(run);
    try {
      if (actor !== "human") this.join(run, "builder", input);
      if (lab) this.labStart(run, input, actor);
      if (input.outcomes) this.proposeOutcomes(run, input, actor);
      this.save(run);
    } catch (error) {
      this.runs.delete(run.id);
      throw error;
    }
    this.dispatch();
    return { runId: run.id, status: run.status, next: this.next(run).next };
  }

  launchBuilder(run) {
    const lab = run.mode === "lab";
    this.push(run, "launch_builder", "t3_thread_launch", {
      title: `${lab ? "Lab" : "Build"} · ${run.title}`.slice(0, 120),
      message: lab ? researcherPrompt(run) : builderPrompt(run),
      ...this.place(run, this.cfg(run).builder),
    });
  }

  /** Settings for the run's project folder, or the workspace's when it has none of its own. */
  cfg(run) {
    return settingsFor(this.config, run?.repoPath);
  }

  place(run, model) {
    const { projectId, environmentId } = this.cfg(run);
    return {
      ...(projectId && { projectId }),
      ...(environmentId && { environmentId }),
      ...(model && { modelSelection: model }),
    };
  }

  join(run, role, { threadId, link, model } = {}) {
    // Everything that can be refused is checked before anything changes.
    const id = threadIdOf(threadId);
    link = maybe(link, "link", 600);
    model = maybe(model, "model", 100);
    let member = role === "builder" ? this.builder(run) : run.members.find((m) => m.role === role && m.threadId === id && id);
    if (role === "builder" && member?.threadId && id && member.threadId !== id) {
      if (run.members.some((m) => m.role === "critic" && m.threadId === id))
        fail("This thread already judged this run, so it cannot build it.");
      if (age(member.lastSeenAt) < QUIET)
        fail(`Another builder thread is active on this run (${member.threadId}). Only one agent may build.`, 409);
      member.leftAt = now();
      this.event(run, "builder_changed", "A new builder thread took over", "builder");
      member = null;
    }
    if (!member) {
      member = { id: uid("m"), role, threadId: "", link: "", model: "", joinedAt: now(), doing: "" };
      run.members.push(member);
    }
    if (id) member.threadId = id;
    if (link) member.link = link;
    if (!member.link && id && this.cfg(run).environmentId)
      member.link = `t3-thread://v2/${this.cfg(run).environmentId}/${encodeURIComponent(id)}`;
    if (model) member.model = model;
    member.lastSeenAt = now();
    delete member.nudgedAt;
    return member;
  }

  parseOutcomes(input) {
    const items = list(input);
    if (!items.length || items.length > 6) fail("Give one to six outcomes. Fewer, sharper outcomes work better.");
    const used = new Set();
    const outcomes = items.map((o, i) => {
      const id = (o.id || `o${i + 1}`).toString();
      if (!/^[a-z0-9-]{1,40}$/i.test(id) || used.has(id)) fail(`Outcome ID ${id} is not usable or repeats`);
      used.add(id);
      return {
        id,
        title: text(o.title, `Outcome ${id} title`, { min: 8, max: 160 }),
        check: text(o.check, `Outcome ${id} check`, { min: 15, max: 500 }),
        falsifier: text(o.falsifier, `Outcome ${id} falsifier`, { min: 15, max: 400 }),
        stage: oneOf(o.stage || "core", STAGES, `Outcome ${id} stage`),
        judgedBy: oneOf(o.judgedBy || "critic", ["critic", "check"], `Outcome ${id} judgedBy`),
        scope: list(o.scope).map((s) => text(s, "scope", { max: 200 })).slice(0, 12),
      };
    });
    if (outcomes.some((o) => o.stage === "core" && o.judgedBy === "check")) fail("A core outcome needs a critic. A command alone is too easy to satisfy without meeting the goal.");
    if (!outcomes.some((o) => o.stage === "core")) fail("At least one outcome must be core: the thing that makes the goal true.");
    return outcomes;
  }

  proposeOutcomes(run, input, actor) {
    const outcomes = this.parseOutcomes(input.outcomes);
    const checkCommand =
      input.checkCommand === undefined ? run.checkCommand : maybe(input.checkCommand, "checkCommand", 500);
    const usual = this.cfg(run).checkCommand || "";
    const proposal = { outcomes, checkCommand, team: run.team, repoPath: run.repoPath, ...(checkCommand !== usual && { usualCheck: usual }) };
    if (outcomes.some((o) => o.judgedBy === "check") && !checkCommand) fail("An outcome judged by the check needs a checkCommand.");
    const needsClick =
      checkCommand && checkCommand !== usual ? "it lets Studio run a new command on this PC."
      : checkCommand !== usual ? "it drops the usual check."
      : path.relative(run.repoPath, this.cfg(run).repoPath) ? "it works in a different project folder."
      : "";
    const reason =
      run.agreedAt && actor !== "human" ? text(input.reason, "reason (why the agreed outcomes should change)", { min: 15, max: 500 }) : "";
    this.replaceDecisions(run, ["brief", "brief_change"]);
    if (reason) {
      return this.decide(run, {
        kind: "brief_change",
        title: "The builder wants to change what counts as done",
        detail: reason,
        proposal,
        blocking: false,
        options: [
          { id: "keep", label: "Keep the agreed outcomes", effect: "Nothing changes. The builder is told to continue." },
          { id: "apply", label: "Use the new outcomes", effect: "Outcomes whose wording changed must be proven again." },
        ],
        recommended: "keep",
      });
    }
    if (actor === "human") {
      this.applyBrief(run, proposal);
      return null;
    }
    run.outcomes = outcomes.map((o) => ({ ...o, status: "unproven" }));
    run.checkCommand = checkCommand;
    return this.decide(run, {
      kind: "brief",
      title: "Agree what counts as done",
      detail: "Work is judged only against these outcomes. Once you agree, the builder cannot change them without asking you.",
      proposal,
      needsClick,
      options: [
        { id: "agree", label: "Agree and start", effect: "Locks the outcomes and check command. The builder starts." },
        { id: "change", label: "Ask for changes", effect: "Sends your note to the builder, who proposes again.", needsText: true },
      ],
      recommended: "agree",
    });
  }

  applyBrief(run, { outcomes, checkCommand }) {
    const before = new Map(run.outcomes.map((o) => [o.id, o]));
    const same = (a, b) =>
      ["title", "check", "falsifier", "stage", "judgedBy"].every((k) => a[k] === b[k]) &&
      JSON.stringify(a.scope) === JSON.stringify(b.scope);
    const commandChanged = checkCommand !== run.checkCommand;
    run.outcomes = outcomes.map((o) => {
      const old = before.get(o.id);
      if (!old || !same(old, o)) return { ...o, status: "unproven" };
      if (commandChanged && old.status === "proven")
        return { ...old, status: "recheck", staleReason: "The check command changed" };
      return old;
    });
    run.checkCommand = checkCommand;
    const sub = this.current(run);
    if (run.agreedAt && sub && ["checking", "review"].includes(sub.status)) this.withdraw(run, sub, "The agreed outcomes changed");
    if (!run.agreedAt) {
      run.agreedAt = now();
      if (run.status === "paused") run.pausedFrom = "running";
      else run.status = "running";
    }
    this.trimTasks(run);
    this.replaceDecisions(run, ["brief", "brief_change", "ready", "critic", "judge", "approach", "limit"]);
    this.event(run, "agreed", "Outcomes agreed", "lead");
    if (run.outcomes.every((o) => o.status === "proven")) this.markReady(run);
  }

  /** Tasks must not point at outcomes that no longer exist. */
  trimTasks(run) {
    for (const t of run.tasks) {
      const kept = (t.outcomeIds || []).filter((id) => run.outcomes.some((o) => o.id === id));
      if (t.kind === "build" && t.outcomeIds?.length && !kept.length && ["next", "active"].includes(t.status)) t.status = "parked";
      t.outcomeIds = kept;
    }
  }

  replaceDecisions(run, kinds) {
    for (const d of this.openDecisions(run)) if (kinds.includes(d.kind)) d.status = "replaced";
  }

  // Decisions: the only way the team waits for a person

  decide(run, { kind, title, detail = "", options, recommended = "", blocking = true, ...rest }) {
    const decision = {
      id: uid("d"),
      at: now(),
      kind,
      title,
      detail,
      options,
      recommended,
      blocking,
      status: "open",
      ...rest,
    };
    run.decisions.push(decision);
    this.event(run, "decision", title, rest.by || "studio", { decisionId: decision.id });
    return decision;
  }

  ask(id, input) {
    const run = this.live(id);
    if (run.status === "done") fail(FINISHED, 409);
    if (this.openDecisions(run).filter((d) => d.kind === "question").length >= 3)
      fail("Three questions are already waiting. Combine or drop one before asking more.");
    const options = list(input.options).map((o, i) => ({
      id: String(o.id || `option-${i + 1}`).slice(0, 40),
      label: text(o.label, "option label", { max: 80 }),
      effect: text(o.effect, "option effect (what happens if they choose it)", { min: 8, max: 240 }),
    }));
    if (options.length < 2 || options.length > 4) fail("Give two to four options, each with its effect.");
    if (new Set(options.map((o) => o.id)).size !== options.length) fail("Option IDs must differ.");
    const recommended = oneOf(input.recommended, options.map((o) => o.id), "recommended");
    const decision = this.decide(run, {
      kind: "question",
      title: text(input.question, "question", { min: 8, max: 200 }),
      detail: text(input.why, "why (what you found and the tradeoff)", { min: 15, max: 900 }),
      options,
      recommended,
      blocking: input.blocking !== false,
      by: "builder",
    });
    this.save(run);
    return { decisionId: decision.id, next: this.next(run).next };
  }

  /** via: "studio" when the lead clicked, "chat" when an agent quoted them. */
  async answer(id, input, actor) {
    return this.exclusive(id, () => {
      const run = this.live(id);
      if (run.status === "paused") fail("The run is paused. The lead has to resume it first.", 409);
      const decision =
        run.decisions.find((d) => d.id === input.decisionId) || fail(`No decision called ${input.decisionId}`, 404);
      if (decision.status !== "open") fail("That decision is no longer open.", 409);
      const option =
        decision.options.find((o) => o.id === input.choice) ||
        fail(`choice must be one of: ${decision.options.map((o) => o.id).join(", ")}`);
      const note = maybe(input.note, "note", 2000);
      if (actor !== "human") {
        if (!RELAYABLE.has(decision.kind) && !decision.relayable) fail("The lead has to answer this one in Studio. Give them the link.", 403);
        if (decision.needsClick) fail(`The lead has to answer this one in Studio: ${decision.needsClick}`, 403);
      }
      if (decision.kind === "judge" && run.submissions.find((s) => s.id === decision.submissionId)?.status !== "review")
        fail("That submission is no longer waiting for a verdict.", 409);
      if (option.needsText && !note) fail(`"${option.label}" needs a note saying what to change.`);
      if (actor !== "human") decision.quote = text(input.quote, "quote (the lead's exact words)", { min: 2, max: 1000 });
      this.checkpoint(run, decision);
      Object.assign(decision, {
        status: "answered",
        choice: option.id,
        note,
        answeredAt: now(),
        via: actor === "human" ? "studio" : "chat",
      });
      this.event(run, "answered", `${decision.title}: ${option.label}`, actor === "human" ? "lead" : "relayed", {
        decisionId: decision.id,
      });
      this.applyAnswer(run, decision, option, note);
      this.save(run);
      this.dispatch();
      return { status: run.status, applied: option.effect, ...(actor === "human" ? {} : { next: this.next(run).next }) };
    });
  }

  /** Enough state to undo an answer the lead says they never gave. */
  checkpoint(run, decision) {
    if (decision.kind === "criteria") decision.before = { criteria: structuredClone(run.lab.criteria) };
    if (decision.kind !== "brief") return;
    decision.before = structuredClone({
      status: run.status,
      agreedAt: run.agreedAt,
      outcomes: run.outcomes,
      attempts: run.attempts,
      limits: run.limits,
      checkCommand: run.checkCommand,
    });
  }

  applyAnswer(run, decision, option, note) {
    if (run.mode === "lab" && (LAB_KINDS.has(decision.kind) || decision.kind === "question")) return this.labAnswer(run, decision, option, note);
    const said = note ? ` Note: "${note}"` : "";
    const key = `${decision.kind}:${option.id}`;
    const tell = (body) => this.message(run, body, "answer");
    switch (key) {
      case "brief:agree":
        this.applyBrief(run, decision.proposal);
        return tell(`Outcomes agreed. Start with the core.${said}`);
      case "brief:change":
        return tell(`Change the proposed outcomes: "${note}"`);
      case "brief_change:apply":
        this.applyBrief(run, decision.proposal);
        return tell(`Your new outcomes are agreed.${said}`);
      case "brief_change:keep":
        return tell(`Keep the agreed outcomes as they are.${said}`);
      case "approach:continue":
        this.attempt(run).dry = 0;
        return tell(`Continue with the current approach.${said}`);
      case "approach:fresh":
        this.startFresh(run, note || "The approach stopped making progress");
        return;
      case "approach:rethink":
        return tell(`Propose different outcomes with studio_outcomes and explain why.${said}`);
      case "limit:more":
        run.limits.rounds += 4;
        return tell(`Four more review rounds are allowed.${said}`);
      case "limit:pause":
        return this.doPause(run, "Review rounds used up", "lead");
      case "ready:accept":
        run.status = "done";
        run.doneAt = now();
        run.acceptedCommit = this.current(run)?.commit || null;
        for (const d of this.openDecisions(run)) d.status = "replaced";
        this.event(run, "accepted", "You accepted the result", "lead");
        return tell(`Accepted. Finish any agreed delivery steps, such as merging, then stop.${said}`);
      case "ready:back":
        this.attempt(run).sentBack = (this.attempt(run).sentBack || 0) + 1;
        for (const o of run.outcomes) o.status = o.status === "proven" ? "recheck" : o.status;
        for (const o of run.outcomes) if (o.status === "recheck") o.staleReason = `The lead sent it back: "${note}"`;
        return tell(`Not accepted yet: "${note}"`);
      case "critic:relaunch":
        return this.launchCritic(run, this.current(run));
      case "critic:self":
        return this.askLeadToJudge(run, this.current(run));
      case "judge:met":
      case "judge:not_met": {
        const sub = run.submissions.find((s) => s.id === decision.submissionId);
        if (sub?.status !== "review") fail("That submission is no longer waiting for a verdict.", 409);
        return this.settleReview(run, sub, {
          by: "lead",
          model: "",
          approach: "sound",
          biggestProblem: note,
          findings: sub.claims.map((c) => ({
            outcomeId: c.outcomeId,
            met: option.id === "met" ? "yes" : "no",
            observation: note || "Judged by the lead",
            artifactIds: c.artifactIds,
          })),
        });
      }
      default:
        return tell(`Answer to "${decision.title}": ${option.label}.${said}`);
    }
  }

  /** The lead says a relayed answer was not theirs. */
  dispute(id, input, actor) {
    this.needHuman(actor);
    return this.exclusive(id, () => this.doDispute(id, input));
  }

  doDispute(id, { decisionId, recordId }) {
    const run = this.live(id);
    if (recordId && run.lab) return this.disputeRecord(run, recordId);
    const decision = run.decisions.find((d) => d.id === decisionId);
    if (!decision || decision.via !== "chat" || decision.status !== "answered") fail("Nothing to undo there.", 409);
    if (decision.before) {
      const sub = this.current(run);
      if (["checking", "review"].includes(sub?.status)) this.withdraw(run, sub, "You had not agreed the outcomes");
      for (const d of this.openDecisions(run)) if (d.kind !== "question") d.status = "replaced";
      const paused = run.status === "paused";
      Object.assign(run, structuredClone(decision.before));
      if (paused) Object.assign(run, { status: "paused", pausedFrom: decision.before.status });
      this.trimTasks(run);
    }
    for (const r of run.lab?.record || []) if (r.decisionId === decision.id) r.status = "disputed";
    if (decision.kind === "criteria" && run.lab) run.lab.criteria = decision.before?.criteria || [];
    Object.assign(decision, { status: "open", disputed: true });
    for (const key of ["choice", "note", "answeredAt", "via", "before"]) delete decision[key];
    this.event(run, "disputed", `You took back a relayed answer: ${decision.title}`, "lead");
    this.message(run, `I did not give the answer you passed on for "${decision.title}". Stop acting on it and wait for me.`, "answer");
    this.save(run);
    this.dispatch();
    return { status: run.status };
  }

  startFresh(run, reason) {
    const attempt = this.attempt(run);
    attempt.endedAt = now();
    attempt.reason = reason;
    run.attempts.push({ n: attempt.n + 1, startedAt: now(), proven: [], dry: 0 });
    for (const o of run.outcomes) {
      o.status = "unproven";
      delete o.proof;
      delete o.staleReason;
      o.finding = "";
    }
    const sub = this.current(run);
    if (sub && ["checking", "review"].includes(sub.status)) this.withdraw(run, sub, "A new approach started");
    for (const t of run.tasks) if (["next", "active"].includes(t.status)) t.status = "parked";
    for (const d of this.openDecisions(run)) if (["approach", "limit", "ready", "critic", "judge"].includes(d.kind)) d.status = "replaced";
    if (run.status === "done") run.status = "running";
    this.event(run, "fresh_start", `Started approach ${attempt.n + 1}: ${reason}`, "lead");
    this.message(
      run,
      `Start a different approach. Reason: "${reason}". Old proof no longer counts and old tasks are parked. Earlier commits stay in Git. Say what you will do differently before building.`,
      "answer",
    );
  }

  // Members checking in

  /** One call that says hello, returns only what this moment needs, and names one next action. */
  async checkIn(id, input = {}) {
    const run = this.get(id);
    if (run.legacy || run.settled) return { runId: id, state: "closed", next: "This run is closed. Stop work on it." };
    const known = this.builder(run);
    const from = threadIdOf(input.threadId);
    if (from && run.members.some((m) => m.role === "critic" && m.threadId === from))
      return { runId: id, state: "critic", next: "You judged this run. The builder uses studio_next. Finish with studio_verdict, then stop." };
    if (from && run.members.some((m) => m.replaced && m.threadId === from))
      return { runId: id, state: "replaced", next: "The lead replaced this builder thread. Stop work on this run and change nothing more." };
    if (!from && run.members.some((m) => m.replaced))
      return { runId: id, state: "identify", next: "A builder was replaced on this run. Call studio_next again with threadId set to this T3 thread's ID, so Studio knows which one you are." };
    const isNew = from && known?.threadId !== from;
    const doing = maybe(input.doing, "doing", 200);
    const member = this.join(run, "builder", input);
    if (doing) member.doing = doing;
    if (input.expectMinutes) {
      const minutes = Math.min(Math.max(Number(input.expectMinutes) || 0, 0), 240);
      member.quietUntil = new Date(Date.now() + minutes * MINUTE).toISOString();
    } else delete member.quietUntil;
    for (const item of run.outbox)
      if (item.kind === "wake" && item.state === "pending" && item.threadId === member.threadId) item.state = "cancelled";
    if (isNew && known) for (const m of run.messages.slice(-4)) if (m.status === "seen") m.status = "sent";
    if (isNew) this.event(run, "joined", `Builder joined${member.model ? `: ${member.model}` : ""}`, "builder");
    let view = this.next(run);
    if (input.waitSeconds && view.wait && !view.messages) {
      this.save(run);
      await this.waitFor(run, Math.min(Number(input.waitSeconds) || 0, 50) * 1000);
      if (this.runs.get(id) !== run || run.settled) return { runId: id, state: "closed", next: "This run is closed. Stop work on it." };
      if (member.leftAt) return { runId: id, state: "replaced", next: "Another builder took over this run. Stop work on it and change nothing more." };
      member.lastSeenAt = now();
      for (const item of run.outbox)
        if (item.kind === "wake" && item.state === "pending" && item.threadId === member.threadId) item.state = "cancelled";
      view = this.next(run);
    }
    // The builder now holds the critic's token, so this proof can never count as fully independent.
    if (view.state === "start_critic") this.current(run).startedByBuilder = true;
    if (view.state === "start_reviewer") for (const ms of run.lab.milestones) for (const r of ms.reviews) if (r.id === view.reviewId) r.startedByBuilder = true;
    for (const m of run.messages) if (m.status === "sent") Object.assign(m, { status: "seen", seenAt: now() });
    this.save(run);
    return view;
  }

  /** Recent words from the lead, for a thread that joined late or lost its memory. */
  said(run) {
    return run.messages.slice(-4).map((m) => m.text);
  }

  waitFor(run, ms) {
    const before = this.next(run).next;
    return new Promise((resolve) => {
      const done = (id) => {
        if (id && id !== run.id) return;
        if (id && this.next(run).next === before && !run.messages.some((m) => m.status === "sent")) return;
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(() => done(), ms);
      this.waiters.add(done);
    });
  }

  next(run) {
    const messages = run.messages
      .filter((m) => m.status !== "done" && (m.status === "sent" || m.kind === "note"))
      .map((m) => ({ id: m.id, text: m.text, ...(m.kind === "note" && { reply: `studio_report with replyTo "${m.id}"` }) }));
    const out = (state, next, extra = {}) => ({
      runId: run.id,
      state,
      ...(messages.length && { messages }),
      next,
      ...extra,
    });
    const later = this.route() === "none" ? "Call studio_next with waitSeconds 50 until that changes. Studio cannot wake this thread." : "End your turn. Studio wakes you.";
    if (run.mode === "lab") return this.labNext(run, out, later);
    const board = {
      outcomes: run.outcomes.map((o) => ({
        id: o.id,
        stage: o.stage,
        title: o.title,
        status: o.status,
        ...(o.status !== "proven" && { check: o.check, falsifier: o.falsifier }),
        ...(o.finding && o.status !== "proven" && { finding: o.finding }),
        ...(o.status === "recheck" && { why: o.staleReason }),
      })),
      tasks: run.tasks
        .filter((t) => t.status === "active" || t.status === "next")
        .map((t) => ({ id: t.id, status: t.status, kind: t.kind, title: t.title })),
      roundsLeft: Math.max(0, run.limits.rounds - run.reviews.length),
    };
    if (run.status === "paused") return out("paused", `Paused by the lead (${run.pausedReason}). Stop now. Studio wakes this thread when work resumes.`);
    if (run.status === "done") return out("done", "The lead accepted the result. Finish agreed delivery steps, then stop.");
    if (run.status === "agreeing") {
      if (this.openDecisions(run).some((d) => d.kind === "brief"))
        return out("waiting_for_lead", "Your proposed outcomes are waiting for the lead. Summarise them in chat in two or three lines, then end your turn. If the lead agrees in chat, pass their exact words to studio_relay.", { wait: true, decisionId: this.blocking(run)?.id });
      return out("propose", "Read enough of the project to understand the goal, then call studio_outcomes with one to six outcomes. Each needs a check and a falsifier, meaning what would show it only looks done. You may prototype on a throwaway branch first.", {
        goal: run.goal,
        invariants: run.invariants,
        checkCommand: run.checkCommand || "none set: propose one",
        ...(this.said(run).length && { leadSaid: this.said(run) }),
        examples: this.recipes[run.recipe]?.examples || [],
      });
    }
    const blocked = this.blocking(run);
    if (blocked && blocked.kind !== "ready")
      return out("waiting_for_lead", `Waiting for the lead: "${blocked.title}". Tell them in chat in one or two lines, then end your turn. Do not work around it.`, { wait: true, decisionId: blocked.id, options: blocked.options.map((o) => o.id) });
    const sub = this.current(run);
    if (sub?.status === "checking")
      return out("checking", `Studio is running the agreed check on ${short(sub.commit)}. ${later}`, { wait: true });
    if (sub?.status === "review") {
      const relay = run.outbox.find((i) => i.kind === "launch_critic" && ["pending", "failed"].includes(i.state) && this.offerToBuilder(i));
      if (relay)
        return out("start_critic", "Studio cannot start the critic itself. Call this tool with exactly these arguments, then studio_outbox to confirm it.", {
          itemId: relay.id,
          tool: relay.tool,
          args: relay.args,
        });
      return out("in_review", `The critic is judging your submission. Do not explain it to them or change that commit. ${later}`, { wait: true });
    }
    if (blocked)
      return out("waiting_for_lead", "Every outcome is proven. Tell the lead it is ready to look at, then end your turn.", { wait: true, decisionId: blocked.id });
    if (sub?.status === "check_failed")
      return out("fix_check", `The agreed check failed on ${short(sub.commit)}. Fix the cause, commit and submit again.`, { checkOutput: sub.check.tail, ...board });
    if (sub?.status === "check_blocked")
      return out("fix_check", `Studio could not run the agreed check on ${short(sub.commit)}. Fix that, or ask the lead if the command itself is wrong.`, { checkOutput: sub.check.tail, ...board });
    const active = run.tasks.find((t) => t.kind === "build" && t.status === "active");
    if (active)
      return out("build", `Continue "${active.title}". Done when: ${active.doneWhen || "its outcomes hold"}. Commit, then submit evidence with studio_submit.`, board);
    const open = run.outcomes.filter((o) => o.status !== "proven" && (o.status === "recheck" || this.stageOpen(run, o.stage)));
    const target = open.find((o) => o.finding) || open[0];
    return out(
      "choose",
      target
        ? `Work on "${target.title}"${target.finding ? `. The critic said: ${target.finding}` : ""}. Start one build task with studio_task, or submit if you already have evidence.`
        : "Pick the next task.",
      board,
    );
  }

  // Tasks

  task(id, input) {
    const run = this.live(id);
    let item = input.id ? run.tasks.find((t) => t.id === input.id) : null;
    if (input.id && !item) fail(`No task called ${input.id}`);
    const change = {};
    if (!item || input.title !== undefined) change.title = text(input.title, "title", { max: 140 });
    if (input.kind !== undefined || !item) change.kind = oneOf(input.kind || "build", ["build", "scout"], "kind");
    if (input.doneWhen !== undefined || !item) change.doneWhen = text(input.doneWhen, "doneWhen", { min: 5, max: 300 });
    if (input.note !== undefined) change.note = maybe(input.note, "note", 500);
    if (input.outcomeIds) change.outcomeIds = list(input.outcomeIds).map((o) => this.outcome(run, o).id);
    if (input.dependsOn) {
      change.dependsOn = list(input.dependsOn);
      for (const dep of change.dependsOn)
        if (dep === item?.id || !run.tasks.some((t) => t.id === dep)) fail(`Unknown dependency ${dep}`);
      if (item && this.reaches(run, change.dependsOn, item.id)) fail("That dependency would make a loop.");
    }
    const status = oneOf(input.status || item?.status || "next", ["next", "active", "done", "parked"], "status");
    const merged = { outcomeIds: [], dependsOn: [], note: "", ...item, ...change };
    if (status === "active" && item?.status !== "active") {
      if (run.status === "paused") fail("The run is paused.", 409);
      const busy = run.tasks.filter((t) => t.status === "active" && t.kind === merged.kind && t.id !== item?.id);
      if (merged.kind === "build") {
        if (run.mode === "lab") fail("A lab has no build tasks. Set the focus with studio_note and run studio_checkpoint. Scout tasks are fine.", 409);
        if (run.status !== "running") fail("Building starts after the lead agrees the outcomes. Scout tasks are fine now.", 409);
        if (busy.length) fail(`"${busy[0].title}" is already active. Finish or park it first: one build task at a time.`, 409);
        if (!merged.outcomeIds.length) fail("A build task needs outcomeIds: which agreed outcomes does it move?");
        const first = this.missing(run, merged.outcomeIds);
        if (first) fail(`"${first.title}" must be proven first, or be part of the same task.`, 409);
      } else if (busy.length >= MAX_SCOUTS) fail(`At most ${MAX_SCOUTS} scouts at once.`, 409);
      const waiting = merged.dependsOn.map((d) => run.tasks.find((t) => t.id === d)).find((t) => t && t.status !== "done");
      if (waiting) fail(`Waiting on "${waiting.title}".`, 409);
    }
    if (!item) {
      if (run.tasks.filter((t) => t.status === "next").length >= 12) fail("Twelve tasks are already queued. Do or park some first.");
      item = { id: `t${run.tasks.length + 1}`, createdAt: now() };
      run.tasks.push(item);
    }
    const changed = item.status !== status;
    Object.assign(item, merged, { status, updatedAt: now() });
    if (changed && status === "active") item.startedAt = now();
    if (item.kind === "scout" && (input.threadId || input.model)) {
      const scout = this.join(run, "scout", input);
      scout.doing = item.title;
      item.memberId = scout.id;
    }
    if (item.kind === "scout" && ["done", "parked"].includes(status)) {
      const scout = run.members.find((m) => m.id === item.memberId);
      if (scout) scout.leftAt = now();
    }
    if (changed && status !== "next") this.event(run, `task_${status}`, item.title, "builder");
    this.touch(run);
    this.save(run);
    return { id: item.id, status: item.status, ...this.unread(run) };
  }

  reaches(run, from, target) {
    const seen = new Set();
    const queue = [...from];
    while (queue.length) {
      const id = queue.pop();
      if (id === target) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      queue.push(...(run.tasks.find((t) => t.id === id)?.dependsOn || []));
    }
    return false;
  }

  touch(run) {
    const member = this.builder(run);
    if (member) {
      member.lastSeenAt = now();
      delete member.nudgedAt;
    }
  }

  unread(run) {
    const count = run.messages.filter((m) => m.status === "sent").length;
    return count ? { unread: `${count} new from the lead. Call studio_next now.` } : {};
  }

  // Evidence

  async submit(id, input) {
    return this.exclusive(id, async () => {
      const run = this.live(id);
      if (run.mode === "lab") fail("A lab has no submissions. Use studio_checkpoint, and studio_milestone when the focus is met.", 409);
      if (run.status !== "running") fail(`Cannot submit while the run is ${run.status}.`, 409);
      const blocked = this.blocking(run);
      if (blocked && blocked.kind !== "ready") fail(`Waiting for the lead: ${blocked.title}`, 409);
      const last = this.current(run);
      if (last && ["checking", "review"].includes(last.status)) fail("The previous submission is still being judged.", 409);
      const claims = list(input.claims);
      if (!claims.length) fail("claims is required: which outcomes does this prove, with which files?");
      if (new Set(claims.map((c) => c.outcomeId)).size !== claims.length) fail("Claim each outcome once.");
      const knownGaps = text(input.knownGaps, 'knownGaps (write "none known" only if you looked)', { min: 4, max: 1200 });
      const summary = text(input.summary, "summary", { min: 10, max: 1200 });
      const repo = (await checks.isRepo(run.repoPath)) ? run.repoPath : null;
      const commit = repo ? await checks.resolveCommit(repo, input.commit) : null;
      let worktree = null;
      if (input.worktree) {
        worktree = path.resolve(input.worktree);
        const known = repo ? await checks.git(repo, ["worktree", "list", "--porcelain"]) : "";
        const listed = known.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => path.resolve(l.slice(9)).toLowerCase());
        if (!listed.includes(worktree.toLowerCase())) fail("worktree must be a Git worktree of this project.");
      }
      const ids = claims.map((c) => this.outcome(run, c.outcomeId).id);
      const stale = await this.staleAt(run, commit, ids);
      const first = this.missing(run, ids, stale);
      if (first)
        fail(`Include evidence for "${first.title}" in this submission. It comes first${stale.has(first.id) ? ` and needs another look: ${stale.get(first.id)}` : " and is not proven yet"}.`, 409);
      const artifacts = new Map();
      const parsed = [];
      for (const claim of claims) {
        const outcome = this.outcome(run, claim.outcomeId);
        const files = list(claim.artifacts);
        if (!files.length || files.length > 12) fail(`"${outcome.title}" needs one to twelve evidence files.`);
        const artifactIds = [];
        for (const file of files) {
          const given = typeof file === "string" ? { path: file } : file || {};
          const kept = await checks
            .snapshot(run.repoPath, text(given.path, "artifact path", { max: 500 }), path.join(this.dir(run), "evidence"))
            .catch((error) => fail(error.message));
          kept.caption = maybe(given.caption, "caption", 160);
          if (!artifacts.has(kept.id)) artifacts.set(kept.id, kept);
          artifactIds.push(kept.id);
        }
        parsed.push({ outcomeId: outcome.id, artifactIds });
      }
      const key = JSON.stringify([commit, parsed, run.checkCommand, run.attempts.length]);
      const repeat = run.submissions.find((s) => s.key === key && ["judged", "check_failed"].includes(s.status));
      if (repeat) fail("This is the same commit and evidence that was already judged. Change something first.", 409);
      // Diff from the last work an independent judge fully confirmed. Rejected work and work that only
      // passed the check stay in view, so an edited check cannot slip out of sight a round later.
      const trusted = run.reviews.findLast((r) => r.by !== "check" && !r.weak && r.findings.every((f) => f.met === "yes"));
      const judged = run.submissions.find((s) => s.id === trusted?.submissionId)?.commit || run.baseCommit;
      const base = commit && judged ? await checks.git(repo, ["merge-base", judged, commit]).catch(() => null) : null;
      const files = base ? await checks.changedFiles(repo, base, commit) : null;
      if (run.status !== "running" || !this.runs.has(run.id)) fail("The run changed while this was being submitted. Call studio_next.", 409);
      const sub = {
        id: `s${run.submissions.length + 1}`,
        at: now(),
        attempt: run.attempts.length,
        key,
        commit,
        worktree,
        base,
        checkTouched: run.checkCommand ? checks.touchedByCommand(files || [], run.checkCommand) : [],
        changesKnown: files !== null,
        claims: parsed,
        artifacts: [...artifacts.values()],
        summary,
        knownGaps,
        reused: [...artifacts.keys()].filter((a) =>
          run.reviews.some((r) => {
            const old = run.submissions.find((s) => s.id === r.submissionId);
            return r.findings.some((f) => f.met !== "yes" && old.claims.find((c) => c.outcomeId === f.outcomeId).artifactIds.includes(a));
          }),
        ),
        status: "checking",
        token: crypto.randomBytes(18).toString("base64url"),
      };
      for (const [id, reason] of stale) Object.assign(this.outcome(run, id), { status: "recheck", staleReason: reason });
      this.replaceDecisions(run, ["ready"]);
      run.submissions.push(sub);
      this.touch(run);
      // The builder is awake, the reply mentions unread messages, and the check result wakes it soon.
      for (const item of run.outbox) if (item.kind === "wake" && item.state === "pending") item.state = "cancelled";
      this.event(run, "submitted", `Submitted ${short(commit)} as evidence for ${parsed.length} outcome${parsed.length > 1 ? "s" : ""}`, "builder", { submissionId: sub.id });
      this.save(run);
      setImmediate(() => this.runCheck(run, sub));
      return { submissionId: sub.id, commit: short(commit), next: this.next(run).next, ...this.unread(run) };
    });
  }

  /** Proof belongs to a commit. Newer code keeps it only if nothing in the outcome's scope changed. */
  async staleAt(run, commit, claimed) {
    const stale = new Map();
    for (const o of run.outcomes) {
      if (o.status !== "proven" || (commit && o.proof.commit === commit)) continue;
      if (claimed.includes(o.id)) {
        stale.set(o.id, `Being checked again on ${short(commit)}`);
        continue;
      }
      const files = commit && o.proof.commit ? await checks.changedFiles(run.repoPath, o.proof.commit, commit) : null;
      const hit = files === null ? "the project" : o.scope.length ? files.find((f) => checks.inScope(f, o.scope)) : files[0];
      if (hit) stale.set(o.id, `${hit} changed after ${short(o.proof.commit)}`);
    }
    return stale;
  }

  withdraw(run, sub, reason) {
    sub.status = "withdrawn";
    sub.reason = reason;
    for (const item of run.outbox)
      if (item.submissionId === sub.id && ["pending", "claimed", "held"].includes(item.state)) item.state = "cancelled";
  }

  /** A fault here must not take the server down or leave the run waiting for ever. */
  async runCheck(run, sub) {
    try {
      await this.check(run, sub);
    } catch (error) {
      console.error(`Check for ${run.id} ${sub.id} failed:`, error);
      if (sub.status !== "checking" || this.runs.get(run.id) !== run) return;
      sub.status = "check_blocked";
      sub.check = { status: "blocked", command: run.checkCommand, seconds: 0, tail: `Studio hit an error: ${error.message}` };
      this.wakeBuilder(run, "the agreed check could not run.");
      this.save(run);
    }
  }

  async check(run, sub) {
    const result = await checks.verify({
      repo: run.repoPath,
      commit: sub.commit,
      command: run.checkCommand,
      mode: sub.commit ? this.cfg(run).checkMode : "inPlace",
      worktree: sub.worktree,
      minutes: this.cfg(run).checkMinutes,
      include: this.cfg(run).checkInclude,
    });
    return this.exclusive(run.id, () => {
      if (sub.status !== "checking" || this.runs.get(run.id) !== run) return;
      sub.check = result;
      if (result.status === "failed" || result.status === "blocked") {
        sub.status = result.status === "failed" ? "check_failed" : "check_blocked";
        this.event(run, "check_failed", result.status === "failed" ? `The agreed check failed on ${short(sub.commit)}` : "Studio could not run the agreed check", "studio", { submissionId: sub.id });
        this.wakeBuilder(run, result.status === "failed" ? "the agreed check failed." : "the agreed check could not run.");
      } else {
        sub.status = "review";
        sub.reviewStartedAt = now();
        if (result.status === "passed") this.event(run, "check_passed", `The agreed check passed on ${short(sub.commit)}`, "studio", { submissionId: sub.id });
        this.startJudging(run, sub);
      }
      this.save(run);
      this.dispatch();
    });
  }

  /** Nothing is judged while the run is paused. Resuming comes back here. */
  startJudging(run, sub) {
    if (run.status !== "running" || run.settled) return;
    if (this.openDecisions(run).some((d) => d.kind === "judge" && d.submissionId === sub.id)) return;
    const byCheck =
      sub.check.status === "passed" && sub.changesKnown && !sub.checkTouched.length &&
      sub.claims.every((c) => this.outcome(run, c.outcomeId).judgedBy === "check");
    if (byCheck)
      this.settleReview(run, sub, {
        by: "check",
        model: "",
        approach: "sound",
        biggestProblem: "",
        findings: sub.claims.map((c) => ({ ...c, met: "yes", observation: `"${run.checkCommand}" passed on this commit.` })),
      });
    else if (run.team === "solo") this.askLeadToJudge(run, sub);
    else this.launchCritic(run, sub);
  }

  /** Shuts out whoever was judging: a new token, no pending launch and no open question about it. */
  dropCritic(run, sub) {
    this.replaceDecisions(run, ["critic", "judge"]);
    for (const item of run.outbox)
      if (item.kind === "launch_critic" && ["pending", "claimed", "failed", "held"].includes(item.state)) item.state = "cancelled";
    sub.token = crypto.randomBytes(18).toString("base64url");
    for (const key of ["openedAt", "criticThreadId", "criticLink", "criticModel", "startedByBuilder", "launchedByStudio"]) delete sub[key];
  }

  launchCritic(run, sub) {
    if (!sub || sub.status !== "review") return;
    this.dropCritic(run, sub);
    sub.reviewStartedAt = now();
    this.push(run, "launch_critic", "t3_thread_launch", {
      title: `Critic · ${run.title} · ${sub.id}`.slice(0, 120),
      message: criticPrompt(run, sub),
      ...this.place(run, this.cfg(run).critic),
    }, { submissionId: sub.id });
  }

  askLeadToJudge(run, sub) {
    if (sub?.status !== "review") return;
    this.dropCritic(run, sub);
    this.decide(run, {
      kind: "judge",
      title: "Look at the evidence and decide",
      detail: sub.summary,
      submissionId: sub.id,
      options: [
        { id: "met", label: "It holds up", effect: "Marks the submitted outcomes proven." },
        { id: "not_met", label: "Not yet", effect: "Sends your note to the builder.", needsText: true },
      ],
    });
  }

  submissionByToken(run, token) {
    const sub = run.submissions.find((s) => s.token === token && token);
    if (!sub) fail("That token does not match a submission waiting for review. It may have been replaced.", 403);
    if (sub.status !== "review") fail(`This submission is ${sub.status}. Stop here.`, 409);
    return sub;
  }

  /** What the critic reads. The builder's own summary stays out so it cannot frame the judgement. */
  async packet(id, { token }) {
    const run = this.live(id);
    if (run.mode === "lab") return this.labPacket(run, token);
    const sub = this.submissionByToken(run, token);
    sub.openedAt ||= now();
    this.save(run);
    const claimed = sub.claims.map((c) => {
      const o = this.outcome(run, c.outcomeId);
      const earlier = run.reviews
        .filter((r) => r.attempt === run.attempts.length)
        .flatMap((r) => r.findings.filter((f) => f.outcomeId === o.id).map((f) => ({ met: f.met, observation: f.observation, ...(f.triedToBreak && { triedToBreak: f.triedToBreak }) })))
        .slice(-3);
      return { outcomeId: o.id, title: o.title, check: o.check, falsifier: o.falsifier, artifactIds: c.artifactIds, ...(earlier.length && { earlierVerdicts: earlier }) };
    });
    return {
      goal: run.goal,
      mustStayTrue: run.invariants,
      judge: claimed,
      commit: sub.commit,
      repo: run.repoPath,
      diff: sub.commit ? (sub.base ? `git diff ${sub.base} ${sub.commit}` : `git show ${sub.commit}`) : null,
      diffSize: sub.commit && sub.base ? await checks.diffStat(run.repoPath, sub.base, sub.commit) : "",
      check: sub.check.status === "none" ? "No automatic check was agreed. Weigh the evidence accordingly." : `${sub.check.command}: ${sub.check.status} in ${sub.check.seconds}s`,
      artifacts: sub.artifacts.map((a) => ({
        id: a.id,
        name: a.name,
        caption: a.caption,
        path: path.join(this.dir(run), "evidence", a.file),
        ...(sub.reused.includes(a.id) && { warning: "This exact file already failed to convince a critic." }),
      })),
      knownGaps: sub.knownGaps,
      ...(sub.checkTouched.length && { warning: `This change edits tests or files the check runs, so a pass proves less: ${sub.checkTouched.slice(0, 5).join(", ")}` }),
      openRisks: run.risks.filter((r) => r.status !== "resolved").map((r) => r.title),
      note: "Studio ran the check itself. The builder made the evidence files, so confirm they match this commit. Their summary is withheld.",
    };
  }

  async verdict(id, input) {
    return this.exclusive(id, () => {
      const run = this.live(id);
      if (run.mode === "lab") fail("This is a lab review. Use studio_review.", 409);
      const sub = this.submissionByToken(run, input.token);
      if (run.status === "paused") fail("The run is paused. Stop here. A fresh critic starts when it resumes.", 409);
      if (!sub.openedAt) fail("Open the packet first with studio_packet.");
      const given = threadIdOf(input.threadId);
      if (given && sub.criticThreadId && given !== sub.criticThreadId) fail("Studio started a different thread as this submission's critic.", 403);
      const threadId = sub.criticThreadId || given;
      const builder = this.builder(run);
      if (run.members.some((m) => m.role !== "critic" && threadId && m.threadId === threadId))
        fail("The critic must be a different thread from the builder and scouts.", 403);
      if (threadId && run.reviews.some((r) => r.threadId === threadId))
        fail("This thread already judged an earlier submission. Each one needs a fresh critic.", 403);
      // What Studio asked T3 to start beats what the thread says about itself.
      const model = sub.criticModel || text(input.model, "model", { max: 100 });
      const known = new Set(sub.artifacts.map((a) => a.id));
      const findings = list(input.findings).map((f) => {
        const met = oneOf(f.met, ["yes", "no", "unclear"], "met");
        const artifactIds = list(f.artifactIds);
        if (artifactIds.some((a) => !known.has(a))) fail("artifactIds must come from the packet.");
        if (met === "yes" && !artifactIds.length) fail(`A "yes" for ${f.outcomeId} must cite the evidence that shows it.`);
        return {
          outcomeId: f.outcomeId,
          met,
          observation: text(f.observation, "observation (what you saw)", { min: 20, max: 700 }),
          triedToBreak: text(f.triedToBreak, "triedToBreak (how you tested the falsifier)", { min: 15, max: 500 }),
          artifactIds,
        };
      });
      const wanted = sub.claims.map((c) => c.outcomeId).sort().join();
      if (findings.map((f) => f.outcomeId).sort().join() !== wanted) fail(`Give exactly one finding for each of: ${wanted}`);
      const approach = oneOf(input.approach, ["sound", "doubtful"], "approach");
      const clean = approach === "sound" && findings.every((f) => f.met === "yes");
      const biggestProblem = clean ? maybe(input.biggestProblem, "biggestProblem", 700) : text(input.biggestProblem, "biggestProblem", { min: 10, max: 700 });
      const member = this.join(run, "critic", { threadId, link: input.link || sub.criticLink, model });
      member.leftAt = now();
      this.settleReview(run, sub, {
        by: "critic",
        threadId,
        link: member.link,
        model,
        family: modelFamily(model),
        sameFamily: Boolean(builder?.model) && modelFamily(builder.model) === modelFamily(model),
        familyUnknown: !builder?.model,
        startedByBuilder: Boolean(sub.startedByBuilder) || !sub.launchedByStudio,
        approach,
        biggestProblem,
        findings,
      });
      this.save(run);
      this.dispatch();
      return { recorded: true, next: "Your verdict is recorded. Stop here: do not fix anything or contact the builder." };
    });
  }

  settleReview(run, sub, review) {
    const attempt = this.attempt(run);
    const record = { id: `r${run.reviews.length + 1}`, at: now(), submissionId: sub.id, attempt: attempt.n, ...review };
    record.weak = record.by === "critic" && Boolean(record.sameFamily || record.familyUnknown || record.startedByBuilder);
    run.reviews.push(record);
    sub.status = "judged";
    sub.reviewId = record.id;
    this.replaceDecisions(run, ["critic", "judge"]);
    const fresh = [];
    const ordered = [...record.findings].sort(
      (a, b) => STAGES.indexOf(this.outcome(run, a.outcomeId).stage) - STAGES.indexOf(this.outcome(run, b.outcomeId).stage),
    );
    for (const finding of ordered) {
      const o = this.outcome(run, finding.outcomeId);
      if (finding.met === "yes" && this.stageOpen(run, o.stage)) {
        o.status = "proven";
        o.finding = "";
        delete o.staleReason;
        o.proof = {
          submissionId: sub.id,
          reviewId: record.id,
          commit: sub.commit,
          at: record.at,
          by: record.by,
          model: record.model,
          weak: record.weak,
          artifactIds: finding.artifactIds,
          observation: finding.observation,
        };
        if (!attempt.proven.includes(o.id)) {
          attempt.proven.push(o.id);
          fresh.push(o.id);
        }
      } else {
        o.status = finding.met === "no" ? "failed" : "unproven";
        o.finding = finding.met === "yes" ? "This held up, but an earlier outcome did not. Submit them together again." : finding.observation;
        delete o.proof;
      }
    }
    for (const t of run.tasks)
      if (t.kind === "build" && t.status === "active" && t.outcomeIds.every((x) => this.outcome(run, x).status === "proven"))
        Object.assign(t, { status: "done", updatedAt: now() });
    const held = record.findings.filter((f) => this.outcome(run, f.outcomeId).status === "proven");
    const yes = held.length;
    const missed = record.findings.find((f) => !held.includes(f));
    const who = { lead: "You", check: "The agreed check", critic: "The critic" }[record.by];
    const name = (f) => this.outcome(run, f.outcomeId).title;
    this.event(
      run,
      "judged",
      missed
        ? `${who} did not confirm "${name(missed)}". ${this.outcome(run, missed.outcomeId).finding}${yes ? ` Confirmed: ${yes} of ${record.findings.length}.` : ""}`
        : yes === 1 ? `${who} confirmed "${name(held[0])}"` : `${who} confirmed all ${yes} submitted outcomes`,
      record.by,
      { reviewId: record.id },
    );
    if (fresh.length) attempt.dry = 0;
    else if (missed) attempt.dry += 1;
    if (run.outcomes.every((o) => o.status === "proven")) return this.markReady(run, record);
    if (record.approach === "doubtful" || attempt.dry >= NO_PROGRESS)
      this.decide(run, {
        kind: "approach",
        title: record.approach === "doubtful" ? "The critic doubts the approach" : `${attempt.dry} rounds in a row proved nothing new`,
        detail: record.biggestProblem,
        reviewId: record.id,
        options: [
          { id: "fresh", label: "Start a different approach", effect: "Clears old proof, parks open tasks and keeps every commit in Git." },
          { id: "continue", label: "Keep going", effect: "The builder fixes the listed problem and submits again." },
          { id: "rethink", label: "Change the outcomes", effect: "The builder proposes new outcomes for you to agree." },
        ],
        recommended: record.approach === "doubtful" ? "fresh" : "",
      });
    else if (run.reviews.length >= run.limits.rounds)
      this.decide(run, {
        kind: "limit",
        title: `${run.reviews.length} review rounds used`,
        detail: `${run.outcomes.filter((o) => o.status === "proven").length} of ${run.outcomes.length} outcomes are proven. ${record.biggestProblem}`,
        options: [
          { id: "more", label: "Allow four more", effect: "The builder continues." },
          { id: "pause", label: "Pause here", effect: "Stops the team. Nothing is lost." },
        ],
      });
    this.wakeBuilder(run, `the verdict is in: ${yes} of ${record.findings.length} confirmed.`);
  }

  markReady(run, review) {
    this.replaceDecisions(run, ["ready", "approach", "limit"]);
    // Every submission that still carries proof, not only the last one.
    const carrying = run.submissions.filter((s) => run.outcomes.some((o) => o.proof?.submissionId === s.id));
    const real = [...new Set(carrying.map((s) => s.knownGaps).filter((g) => !/^(none|nothing|no)( known)?( gaps)?\.?$/i.test(g)))];
    const gaps = real.join("; ") || (carrying.length && "none known");
    const risks = run.risks.filter((r) => r.status !== "resolved");
    const detail = [
      review?.approach === "doubtful" && `The critic confirmed every outcome but doubts the approach: ${review.biggestProblem}`,
      gaps && `Known gaps: ${gaps}`,
      risks.length && `Open risks: ${risks.map((r) => r.title).join("; ")}`,
    ].filter(Boolean).join("\n");
    this.decide(run, {
      kind: "ready",
      title: "Do you accept this result?",
      detail,
      submissionId: this.current(run)?.id,
      options: [
        { id: "accept", label: "Accept the result", effect: "Finishes this goal and lets the builder deliver." },
        { id: "back", label: "Send it back", effect: "Your note goes to the builder and every outcome is checked again.", needsText: true },
      ],
    });
    this.wakeBuilder(run, "every outcome is proven. It is now with the lead.");
  }

  // Outcomes, risks, reports, messages

  outcomes(id, input, actor) {
    return this.exclusive(id, () => this.changeOutcomes(id, input, actor));
  }

  changeOutcomes(id, input, actor) {
    const run = this.live(id);
    if (run.mode === "lab") fail("A lab has no outcomes. Record the focus and criteria with studio_note.", 409);
    if (run.status === "done") fail(FINISHED, 409);
    const decision = this.proposeOutcomes(run, input, actor);
    if (actor !== "human") this.touch(run);
    else if (run.agreedAt) this.message(run, "I changed the agreed outcomes. Check them before you continue.", "answer");
    this.save(run);
    this.dispatch();
    return { ...(decision && { decisionId: decision.id }), next: this.next(run).next };
  }

  risk(id, input) {
    const run = this.live(id);
    let item = input.id ? run.risks.find((r) => r.id === input.id) || fail(`No risk called ${input.id}`) : null;
    const status = oneOf(input.status || item?.status || "open", ["open", "watching", "resolved"], "status");
    const change = { status, updatedAt: now() };
    if (!item || input.title !== undefined) change.title = text(input.title, "title", { max: 160 });
    if (!item || input.plan !== undefined) change.plan = text(input.plan, "plan (what you will do about it)", { min: 8, max: 400 });
    if (status === "resolved") change.resolution = text(input.resolution ?? item?.resolution, "resolution", { min: 8, max: 400 });
    if (!item) {
      if (run.risks.filter((r) => r.status !== "resolved").length >= 8) fail("Eight risks are open. Resolve or merge some first.");
      item = { id: `k${run.risks.length + 1}`, at: now() };
      run.risks.push(item);
      this.event(run, "risk", `New risk: ${change.title}`, "builder");
    } else if (item.status !== status && status === "resolved") this.event(run, "risk_resolved", `Resolved: ${item.title}`, "builder");
    Object.assign(item, change);
    this.touch(run);
    this.save(run);
    return { id: item.id, status, ...this.unread(run) };
  }

  report(id, input) {
    const run = this.live(id);
    const report = { id: uid("p"), at: now(), text: text(input.text, "text", { max: 900 }) };
    if (input.replyTo) {
      const message = run.messages.find((m) => m.id === input.replyTo) || fail(`No message called ${input.replyTo}`);
      Object.assign(message, { status: "done", reply: report.text, doneAt: now() });
      message.seenAt ||= now();
      report.replyTo = message.id;
    }
    run.reports.push(report);
    if (run.reports.length > 80) run.reports.shift();
    this.touch(run);
    this.save(run);
    return { ok: true, ...this.unread(run) };
  }

  message(run, body, kind = "note") {
    const message = { id: uid("n"), at: now(), text: body, kind, status: "sent" };
    run.messages.push(message);
    if (run.messages.length > 120) run.messages.shift();
    this.wakeBuilder(run, `the lead says: ${body}`, 0);
    return message;
  }

  tell(id, input, actor) {
    this.needHuman(actor);
    const run = this.live(id);
    const message = this.message(run, text(input.text, "text", { max: 3000 }));
    this.event(run, "message", message.text.slice(0, 160), "lead");
    this.save(run);
    this.dispatch();
    return { id: message.id };
  }

  explore(id, input, actor) {
    this.needHuman(actor);
    const run = this.live(id);
    const idea = text(input.text, "idea", { min: 5, max: 3000 });
    this.push(run, "explore", "t3_thread_launch", {
      title: `Explore · ${idea.split("\n")[0]}`.slice(0, 100),
      message: explorePrompt(run, idea),
      ...this.place(run, this.cfg(run).builder),
    });
    this.save(run);
    this.dispatch();
    return { ok: true };
  }

  // Drafts: the lead works out a text in a T3 thread, which can only put it back into Studio's field.

  deskFile() {
    return path.join(this.runsDir, ".drafts.json");
  }

  loadDesk() {
    const desk = { id: DRAFTS, drafts: [], outbox: [] };
    try {
      if (fs.existsSync(this.deskFile())) Object.assign(desk, readJson(this.deskFile()), { id: DRAFTS });
    } catch (error) {
      this.problems.push(`Drafts could not be read: ${error.message}`);
    }
    return desk;
  }

  draft(input, actor) {
    this.needHuman(actor);
    const field = oneOf(input.field, Object.keys(DRAFT_FIELDS), "field");
    const kind = DRAFT_FIELDS[field];
    const run = kind.run ? this.live(input.runId) : null;
    const decision = field === "note" ? run.decisions.find((d) => d.id === input.decisionId && d.status === "open") || fail("That decision is no longer open.", 409) : null;
    if (this.route() === "none") fail("Studio cannot open T3 threads right now. Connect it to T3 Code first (docs/integrations.md).", 409);
    const draft = {
      id: uid("t"),
      token: crypto.randomBytes(12).toString("base64url"),
      at: now(),
      field,
      label: decision ? `Note on "${decision.title}"` : kind.label,
      runId: run?.id || "",
      decisionId: decision?.id || "",
      seed: maybe(input.seed, "seed", kind.max),
      status: "opening",
      text: "",
      title: "",
      threadId: "",
      link: "",
    };
    const desk = this.desk;
    // One draft per field: a newer thread replaces the older one, which can no longer fill it.
    for (const d of desk.drafts)
      if (["opening", "open", "filled"].includes(d.status) && d.field === field && d.runId === draft.runId && d.decisionId === draft.decisionId) d.status = "replaced";
    desk.drafts = desk.drafts.filter((d) => ["opening", "open", "filled"].includes(d.status) || age(d.at) < 7 * 24 * 60 * MINUTE).slice(-40);
    desk.drafts.push(draft);
    const what = {
      tell: "a message to the builder, sent through the run's main thread. It reaches the builder between steps",
      note: `a note to go with their answer to the decision "${decision?.title}". They pick the option themselves in Studio`,
      explore: "an idea to explore in a separate read-only thread. The builder keeps working meanwhile",
      fresh: "the reason for abandoning the current approach and starting a different one. Every outcome must then be proven again",
      goal: "the goal for a new Studio run: what should be true at the end, described as a result rather than steps, plus a short name",
    }[field];
    const lines = [];
    if (run) {
      lines.push(`Run "${run.title}" (${run.status}). Its goal: ${run.goal}`);
      if (run.outcomes.length) lines.push(`Agreed outcomes:\n${run.outcomes.map((o) => `- ${o.title} (${o.status})`).join("\n")}`);
    }
    if (decision) {
      if (decision.detail) lines.push(`The decision: ${decision.detail}`);
      lines.push(`Its options:\n${decision.options.map((o) => `- ${o.label}: ${o.effect}${o.needsText ? " (needs the note)" : ""}`).join("\n")}`);
    }
    if (field === "goal") lines.push(`Project folder: ${this.cfg(run).repoPath}`);
    this.push(desk, "draft", "t3_thread_launch", {
      title: `Draft · ${draft.label}${run ? ` · ${run.title}` : ""}`.slice(0, 100),
      message: draftPrompt(draft, what, lines.join("\n\n")),
      ...this.place(run, this.cfg(run).builder),
    }, { draftId: draft.id });
    this.save(desk);
    this.dispatch();
    return { draftId: draft.id };
  }

  /** Called from the draft's T3 thread. It fills the field and decides nothing. */
  fillDraft(input) {
    const draft = this.desk.drafts.find((d) => d.id === input.draftId) || fail(`No draft called ${input.draftId}`, 404);
    if (!input.token || input.token !== draft.token) fail("That token does not belong to this draft.", 403);
    if (draft.status === "replaced") fail("The lead started a newer draft for this field, so this one can no longer fill it.", 409);
    if (draft.status === "closed") fail("The lead closed this draft in Studio.", 409);
    const kind = DRAFT_FIELDS[draft.field];
    const filled = text(input.text, "text", { min: draft.field === "goal" ? 15 : 1, max: kind.max });
    const title = draft.field === "goal" ? maybe(input.title, "title", 100) : "";
    Object.assign(draft, { text: filled, title, status: "filled", filledAt: now() });
    this.save(this.desk);
    return { ok: true, next: "It is in the field in Studio now. Tell the lead in one line that it is waiting there and that they send it from Studio. Stop." };
  }

  closeDraft({ draftId }, actor) {
    this.needHuman(actor);
    const draft = this.desk.drafts.find((d) => d.id === draftId) || fail(`No draft called ${draftId}`, 404);
    draft.status = "closed";
    for (const item of this.desk.outbox) if (item.draftId === draftId && ["pending", "held", "failed"].includes(item.state)) item.state = "cancelled";
    this.save(this.desk);
    return { ok: true };
  }

  retryDraft({ draftId }, actor) {
    this.needHuman(actor);
    const item = this.desk.outbox.find((i) => i.draftId === draftId && i.state === "failed") || fail("Nothing to retry.", 404);
    Object.assign(item, { state: "pending", tries: 0, notBefore: now(), error: "" });
    delete item.notifiedAt;
    this.save(this.desk);
    this.dispatch();
    return { ok: true };
  }

  /** What the dashboard shows. Tokens and thread instructions stay here. */
  drafts() {
    return this.desk.drafts
      .filter((d) => ["opening", "open", "filled"].includes(d.status))
      .map(({ token, ...d }) => {
        const item = this.desk.outbox.findLast((i) => i.draftId === d.id);
        return { ...d, error: item?.state === "failed" ? item.error : "" };
      });
  }

  // Pausing and closing

  doPause(run, reason, by) {
    if (run.status === "paused") return;
    run.pausedFrom = run.status;
    run.status = "paused";
    run.pausedReason = reason;
    run.pausedAt = now();
    for (const item of run.outbox)
      if (item.state === "pending" && item.kind !== "interrupt") item.state = item.kind === "wake" ? "cancelled" : "held";
    const sub = this.current(run);
    const threads = [this.builder(run)?.threadId, ...run.members.filter((m) => m.role === "scout" && !m.leftAt).map((m) => m.threadId), sub?.status === "review" && sub.criticThreadId, ...(run.lab ? this.labThreads(run) : [])];
    for (const threadId of new Set(threads.filter(Boolean)))
      this.push(run, "interrupt", "t3_thread_interrupt", {
        threadId,
        ...(this.cfg(run).environmentId && { environmentId: this.cfg(run).environmentId }),
        stop: true,
        reason: `Paused in Agent Team Studio: ${reason}`,
      });
    this.event(run, "paused", `Paused: ${reason}`, by);
  }

  /** Anyone may stop the team. Only the lead starts it again. */
  pause(id, input, actor) {
    return this.exclusive(id, () => this.pauseNow(id, input, actor));
  }

  pauseNow(id, input, actor) {
    const run = this.live(id);
    if (run.status === "done") fail("This run is finished.", 409);
    this.doPause(run, maybe(input.reason, "reason", 300) || "No reason given", actor === "human" ? "lead" : "builder");
    this.save(run);
    this.dispatch();
    return { status: run.status };
  }

  resume(id, input, actor) {
    this.needHuman(actor);
    return this.exclusive(id, () => this.resumeNow(id, input));
  }

  resumeNow(id, input) {
    const run = this.live(id);
    if (run.status !== "paused") fail("The run is not paused.", 409);
    run.status = run.pausedFrom || "running";
    delete run.pausedReason;
    this.event(run, "resumed", "Resumed", "lead");
    let critic = false;
    for (const item of run.outbox)
      if (item.kind === "interrupt" && item.state === "pending") item.state = "cancelled";
      else if (item.state === "held") {
        item.state = "pending";
        item.notBefore = now();
        critic ||= item.kind === "launch_critic";
      }
    const sub = this.current(run);
    // The pause stopped a critic mid-read, so judge again with a fresh one.
    if (sub?.status === "review" && !critic) this.startJudging(run, sub);
    if (run.lab) this.labResume(run);
    const member = this.builder(run);
    if (member) member.lastSeenAt = now();
    this.message(run, `Resumed. ${maybe(input.note, "note", 1000) || "Carry on from where you stopped."}`, "answer");
    this.save(run);
    this.dispatch();
    return { status: run.status };
  }

  /** For a builder thread that died or lost its way. The new one picks up from studio_next. */
  replaceBuilder(id, input, actor) {
    this.needHuman(actor);
    return this.exclusive(id, () => this.replaceNow(id));
  }

  replaceNow(id) {
    const run = this.live(id);
    if (["paused", "done"].includes(run.status)) fail(`The run is ${run.status}.`, 409);
    const member = this.builder(run);
    if (member) {
      if (member.threadId)
        this.push(run, "interrupt", "t3_thread_interrupt", {
          threadId: member.threadId,
          ...(this.cfg(run).environmentId && { environmentId: this.cfg(run).environmentId }),
          stop: true,
          reason: "A new builder takes over in Agent Team Studio",
        });
      Object.assign(member, { leftAt: now(), replaced: true });
      for (const item of run.outbox)
        if (item.kind === "wake" && item.threadId === member.threadId && ["pending", "held"].includes(item.state)) item.state = "cancelled";
    }
    // The new thread has not read anything the lead said to the old one.
    for (const m of run.messages.slice(-4)) if (m.status === "seen") m.status = "sent";
    this.launchBuilder(run);
    this.event(run, "builder_changed", "You asked for a new builder", "lead");
    this.save(run);
    this.dispatch();
    return { ok: true };
  }

  freshStart(id, input, actor) {
    this.needHuman(actor);
    return this.exclusive(id, () => this.freshNow(id, input));
  }

  freshNow(id, input) {
    const run = this.live(id);
    if (run.mode === "lab") fail("A lab does not restart. Tell the researcher, or set a new focus with them.", 409);
    if (!run.agreedAt || run.status === "paused") fail("Agree the outcomes and resume first.", 409);
    this.startFresh(run, text(input.reason, "reason", { min: 5, max: 500 }));
    this.save(run);
    this.dispatch();
    return { status: run.status };
  }

  settle(id, input, actor) {
    this.needHuman(actor);
    return this.exclusive(id, () => this.settleNow(id, input));
  }

  settleNow(id, { settled = true }) {
    const run = this.get(id);
    if (run.legacy) fail("Older runs are read-only records.", 409);
    if (settled && ["running", "agreeing"].includes(run.status)) this.doPause(run, "Put away", "lead");
    run.settled = Boolean(settled);
    this.event(run, settled ? "put_away" : "reopened", settled ? "Put away" : "Reopened", "lead");
    this.save(run);
    this.dispatch();
    return { settled: run.settled };
  }

  /** Deleting moves the run to runs/archive, so a wrong click can be undone by hand. */
  remove(id, actor) {
    this.needHuman(actor);
    return this.exclusive(id, () => this.removeNow(id));
  }

  removeNow(id) {
    const run = this.get(id);
    if (!run.legacy && ["running", "agreeing"].includes(run.status) && !run.settled) fail("Pause or put the run away first.", 409);
    const archive = path.join(this.runsDir, "archive");
    fs.mkdirSync(archive, { recursive: true });
    const from = run.legacy ? path.join(this.runsDir, run.file) : this.dir(run);
    fs.renameSync(from, path.join(archive, `${Date.now()}-${path.basename(from)}`));
    this.runs.delete(id);
    this.emit("run", { id, deleted: true });
    return { archived: true };
  }

  seen(id, input, actor) {
    this.needHuman(actor);
    const run = this.get(id);
    if (run.legacy) return { ok: true };
    const at = Date.parse(input.at);
    if (at && at <= Date.now() && at > (Date.parse(run.seenAt) || 0)) {
      run.seenAt = new Date(at).toISOString();
      this.store(run);
    }
    return { ok: true };
  }

  // Outbox: what Studio wants T3 to do. Items survive restarts and are confirmed, not assumed.

  push(run, kind, tool, args, extra = {}) {
    const item = {
      id: uid("x"),
      at: now(),
      kind,
      tool,
      args,
      state: "pending",
      tries: 0,
      notBefore: now(),
      threadId: args.threadId || "",
      ...extra,
    };
    item.args = { ...args, clientRequestId: `studio-${item.id}` };
    run.outbox = run.outbox.filter((i) => ["pending", "claimed", "held", "failed"].includes(i.state) || age(i.at) < 60 * MINUTE);
    run.outbox.push(item);
    return item;
  }

  wakeBuilder(run, reason, delay = WAKE_DELAY) {
    const member = this.builder(run);
    if (!member?.threadId || run.status === "paused") return;
    const pending = run.outbox.find((i) => i.kind === "wake" && i.state === "pending" && i.threadId === member.threadId);
    const reasons = [...(pending?.reasons || []), reason].slice(-4);
    const body = wake(run, reasons.join("\n"), member.threadId);
    const notBefore = new Date(Date.now() + delay).toISOString();
    if (pending) {
      pending.args.message = body;
      pending.reasons = reasons;
      if (notBefore < pending.notBefore) pending.notBefore = notBefore;
      return;
    }
    this.push(run, "wake", "t3_thread_send", {
      threadId: member.threadId,
      ...(this.cfg(run).environmentId && { environmentId: this.cfg(run).environmentId }),
      mode: "auto",
      message: body,
    }, { reasons, notBefore });
  }

  route() {
    return hasBridge(this.env) && !(this.bridgeBroken && age(this.bridgeBrokenAt) < 10 * MINUTE) ? "bridge" : this.env.STUDIO_WEBHOOK_URL ? "webhook" : "none";
  }

  /** Studio's own route is starting this critic, so nobody on the team chose who judges. */
  vouch(run, item) {
    if (item.kind === "launch_critic") run.submissions.find((s) => s.id === item.submissionId).launchedByStudio = true;
    const review = item.kind === "launch_reviewer" && this.reviewOf(run, item);
    if (review) review.launchedByStudio = true;
  }

  offerToBuilder(item) {
    return this.route() === "none" || item.state === "failed";
  }

  /** Puts an item back in line. During a pause nothing but stopping a thread may go out. */
  requeue(run, item) {
    item.state = run.status !== "paused" || item.kind === "interrupt" ? "pending" : item.kind === "wake" ? "cancelled" : "held";
  }

  due(run, item) {
    if (item.state === "claimed" && Date.parse(item.claimUntil) < Date.now()) {
      this.requeue(run, item);
      this.store(run);
    }
    return item.state === "pending" && Date.parse(item.notBefore) <= Date.now();
  }

  async dispatch() {
    if (this.dispatching) return (this.dispatchAgain = true);
    this.dispatching = true;
    try {
      let notify = false;
      for (const run of [...[...this.runs.values()].filter((r) => !r.legacy), this.desk]) {
        for (const item of run.outbox) {
          if (!this.due(run, item)) continue;
          const route = this.route();
          if (route === "bridge") {
            item.state = "claimed";
            item.claimUntil = new Date(Date.now() + LEASE).toISOString();
            this.vouch(run, item);
            this.save(run);
            try {
              const result = await this.call(item.tool, item.args, this.env);
              this.bridgeBroken = "";
              if (this.holder(run.id) !== run) continue;
              this.confirm(run, item, { ok: true, result });
            } catch (error) {
              if (this.holder(run.id) !== run) continue;
              // Bridge credentials expire with the turn that started this process.
              if (BRIDGE_DOWN.test(error.message)) {
                this.bridgeBroken = error.message;
                this.bridgeBrokenAt = now();
                if (item.state === "claimed") this.requeue(run, item);
                this.dispatchAgain = true;
              } else this.confirm(run, item, { ok: false, error: error.message });
            }
            this.save(run);
          } else if (route === "webhook" && age(item.notifiedAt) > LEASE) {
            if (item.tries >= 4) {
              item.state = "failed";
              item.error = "The T3 webhook never picked this up";
              this.save(run);
            } else {
              item.tries += 1;
              item.notifiedAt = now();
              notify = true;
              this.save(run);
            }
          }
        }
      }
      if (notify)
        await fetch(this.env.STUDIO_WEBHOOK_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source: "agent-team-studio", action: "outbox" }),
          signal: AbortSignal.timeout(15_000),
        }).then(
          (r) => (this.webhookError = r.ok ? "" : `The T3 webhook answered ${r.status}`),
          (e) => (this.webhookError = `The T3 webhook could not be reached: ${e.message}`),
        );
    } finally {
      this.dispatching = false;
      if (this.dispatchAgain) {
        this.dispatchAgain = false;
        setImmediate(() => this.dispatch());
      }
    }
  }

  confirm(run, item, { ok, result = {}, error = "" }) {
    if (["done", "cancelled"].includes(item.state)) return;
    if (!ok && item.kind === "interrupt") {
      // Usually the thread had already stopped.
      Object.assign(item, { state: "done", error: String(error).slice(0, 300) });
      return;
    }
    if (!ok) {
      item.error = String(error || "Unknown error").slice(0, 300);
      item.tries += 1;
      if (item.tries >= 3 && run.status !== "paused") item.state = "failed";
      else this.requeue(run, item);
      item.notBefore = new Date(Date.now() + 30_000).toISOString();
      return;
    }
    item.state = "done";
    item.doneAt = now();
    const link = result.link || result.thread?.link || "";
    const url = String(link).match(/t3-thread:\/\/[^)\s]+/)?.[0] || "";
    const threadId = threadIdOf(result.threadId || result.thread?.threadId || url);
    if (item.kind === "launch_builder" && threadId) {
      if (!this.builder(run)?.threadId) this.join(run, "builder", { threadId, link: url, model: this.cfg(run).builder?.model });
    } else if (item.kind === "launch_critic") {
      const sub = run.submissions.find((s) => s.id === item.submissionId);
      if (sub) Object.assign(sub, { criticThreadId: threadId, criticLink: url, criticModel: this.cfg(run).critic?.model || "" });
    } else if (item.kind === "launch_reviewer") {
      const review = this.reviewOf(run, item);
      if (review && ["launching", "reading"].includes(review.status)) Object.assign(review, { threadId, link: url });
    }
    // It was already on its way when the lead paused, so stop it too.
    if (run.status === "paused" && threadId && item.kind.startsWith("launch_"))
      this.push(run, "interrupt", "t3_thread_interrupt", {
        threadId,
        ...(this.cfg(run).environmentId && { environmentId: this.cfg(run).environmentId }),
        stop: true,
        reason: "Paused in Agent Team Studio",
      });
    if (item.kind === "explore")
      this.event(run, "explore", "An idea thread is open", "studio", { link: url });
    if (item.kind === "draft") {
      const draft = this.desk.drafts.find((d) => d.id === item.draftId);
      if (draft) Object.assign(draft, { threadId, link: url, status: draft.status === "opening" ? "open" : draft.status });
    }
  }

  /** The outbox carries the critic's token, so only the dispatcher may open it. */
  dispatcherKey() {
    const file = path.join(this.runsDir, ".dispatcher-key");
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(18).toString("base64url"));
    return fs.readFileSync(file, "utf8").trim();
  }

  needDispatcher(key) {
    if (key !== this.dispatcherKey()) fail("Only the T3 dispatcher uses the outbox. Builders and critics never need it.", 403);
  }

  claimOutbox({ key, by = "dispatcher" } = {}) {
    this.needDispatcher(key);
    const items = [];
    for (const run of [...this.runs.values(), this.desk]) {
      if (run.legacy) continue;
      this.guard(run.id, () => {
        const mine = [];
        for (const item of run.outbox) {
          if (items.length + mine.length >= 6 || !this.due(run, item)) continue;
          Object.assign(item, { state: "claimed", claimedBy: String(by).slice(0, 60), claimUntil: new Date(Date.now() + LEASE).toISOString() });
          this.vouch(run, item);
          mine.push({ runId: run.id, itemId: item.id, tool: item.tool, args: item.args });
        }
        if (mine.length) this.save(run);
        items.push(...mine);
      });
    }
    return {
      items,
      next: items.length
        ? "For each item call its T3 tool with exactly these args, then studio_outbox with action done and the returned threadId and link, or action failed with the error."
        : "Nothing is waiting. Stop.",
    };
  }

  ackOutbox(id, input) {
    const run = id === DRAFTS ? this.desk : this.get(id);
    const item = run.outbox?.find((i) => i.id === input.itemId) || fail(`No outbox item called ${input.itemId}`, 404);
    const offered = ["launch_critic", "launch_reviewer"].includes(item.kind) && ["pending", "failed"].includes(item.state) && this.offerToBuilder(item);
    if (input.key || !offered) this.needDispatcher(input.key);
    else if (input.ok) {
      // The builder started it, so the token passed through their hands. Say so on the proof.
      const sub = run.submissions.find((s) => s.id === item.submissionId);
      if (sub) sub.startedByBuilder = true;
      const review = this.reviewOf(run, item);
      if (review) review.startedByBuilder = true;
    }
    this.confirm(run, item, { ok: input.ok, result: { threadId: input.threadId, link: input.link }, error: input.error });
    this.save(run);
    this.dispatch();
    return { state: item.state };
  }

  retryOutbox(id, { itemId }, actor) {
    this.needHuman(actor);
    const run = this.live(id);
    if (run.status === "paused") fail("The run is paused. Resume it first.", 409);
    const item = run.outbox.find((i) => i.id === itemId && i.state === "failed") || fail("Nothing to retry.", 404);
    Object.assign(item, { state: "pending", tries: 0, notBefore: now(), error: "" });
    delete item.notifiedAt;
    this.save(run);
    this.dispatch();
    return { ok: true };
  }

  // Watching for silence. No model is asked anything here.

  async tick() {
    for (const run of this.runs.values()) {
      if (run.legacy || run.settled || run.status !== "running") continue;
      if (run.lab && this.labTick(run)) continue;
      const sub = this.current(run);
      if (sub?.status === "review" && run.team !== "solo") {
        const waiting = this.openDecisions(run).some((d) => ["critic", "judge"].includes(d.kind));
        if (!waiting && age(sub.reviewStartedAt) > CRITIC_QUIET) {
          this.decide(run, {
            kind: "critic",
            title: "The critic has gone quiet",
            detail: `No verdict ${Math.round(CRITIC_QUIET / MINUTE)} minutes after the check passed.`,
            options: [
              { id: "relaunch", label: "Start a new critic", effect: "The old one can no longer answer." },
              { id: "self", label: "I will judge it", effect: "Shows you the evidence and asks for your verdict." },
            ],
            recommended: "relaunch",
          });
          this.save(run);
        }
        continue;
      }
      if (this.blocking(run) || sub?.status === "checking") continue;
      const member = this.builder(run);
      if (!member?.threadId || member.nudgedAt || Date.parse(member.quietUntil) > Date.now()) continue;
      if (age(member.lastSeenAt) > QUIET) {
        member.nudgedAt = now();
        this.wakeBuilder(run, "you have not checked in for a while. If you are mid-task, call studio_next with expectMinutes.", 0);
        this.save(run);
      }
    }
    await this.dispatch();
    await this.sleepCheck();
  }

  /** True when the builder should be working but nothing has been heard from it. */
  silent(run) {
    const member = this.builder(run);
    if (run.status !== "running" || this.blocking(run) || !member) return false;
    if (["checking", "review"].includes(this.current(run)?.status)) return false;
    return Boolean(member.nudgedAt) && age(member.nudgedAt) > 10 * MINUTE;
  }

  // Sleep when done. Counts Studio runs, and T3 threads when T3 can be asked.

  setSleep(input, actor) {
    this.needHuman(actor);
    this.sleep = { armed: Boolean(input.armed), note: input.armed ? "Waiting for the team to finish" : "", quiet: 0 };
    this.emit("sleep", this.sleep);
    return this.sleep;
  }

  async sleepCheck(suspend = this.suspend) {
    if (!this.sleep.armed || (this.sleep.checkedAt && age(this.sleep.checkedAt) < MINUTE)) return;
    this.sleep.checkedAt = now();
    const busy = [...this.runs.values()].filter(
      (r) => !r.legacy && !r.settled && ["running", "agreeing"].includes(r.status) && (!this.blocking(r) || ["checking", "review"].includes(this.current(r)?.status)),
    );
    let note = busy.length ? `Waiting for ${busy[0].title}` : "";
    if (!note && this.route() === "bridge") {
      try {
        const res = await this.call("t3_thread_list", { statuses: ["running", "starting", "queued"], includeSubagents: true, limit: 20 }, this.env);
        const open = (res.threads || []).filter((t) => !t.settled).length;
        if (open) note = `Waiting for ${open} other T3 thread${open > 1 ? "s" : ""}`;
      } catch {
        note = "";
      }
    }
    this.sleep.quiet = note ? 0 : (this.sleep.quiet || 0) + 1;
    this.sleep.note = note || "Everything is quiet. Sleeping in a few minutes";
    if (this.sleep.quiet > 5) {
      this.sleep = { armed: false, note: "" };
      suspend?.();
    }
    this.emit("sleep", this.sleep);
  }
}

installLab(Studio, { StudioError, modelFamily, threadIdOf });
