import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as checks from "./checks.mjs";
import { reviewerPrompt } from "./prompts.mjs";
import { age, helpers, list, now, short } from "./util.mjs";

/**
 * Lab mode: one researcher works with the lead in chat, and Studio keeps the notebook, runs the lab check,
 * hides the held-out set, shows variants blind and brings in reviewers at milestones.
 * Nothing here judges the work itself. It records, runs and compares.
 */

const MINUTE = 60_000;
const REVIEWER_QUIET = 40 * MINUTE;
const LETTERS = ["A", "B", "C", "D"];
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
export const LAB_KINDS = new Set(["criteria", "checker", "compare", "milestone", "reviewer"]);
const ACTIVE_MILESTONE = ["reviewing", "responding", "recheck", "with_lead"];
const LENSES = {
  evidence:
    "Does the lab prove what it claims? Try to break the checker and its lineup, compare every claim with the numbers behind it, look for overclaims, tuning on data that should be unseen, and bugs in the experiments.",
  readiness:
    "Is this ready for the next step? Look for what is missing against the goal and the criteria, what will break when it meets the real thing, rules that do not earn their place, and decisions only the lead can make.",
  general:
    "Two questions: does the lab prove what it claims, and is it ready for the next step? Try to break the checker, check claims against their numbers, and look for what is missing.",
};
export const REPORT_FORMAT =
  'Write JSON to the file named in STUDIO_LAB_REPORT: { "lineup": [{ "name", "expect": "pass"|"fail", "result": "pass"|"fail", "failed": [check names], "target": check that must catch it }], "checks": [{ "name", "dev": { "passed", "total" }, "heldOut": { "passed", "total" } }], "promises": [{ "id", "held": true|false, "value" }], "constants": [{ "name", "source": reference id | "taste" | "tuned" }], "pictures": [{ "path", "caption" }] }. Unseen seeds arrive in STUDIO_LAB_HELDOUT, comma separated, and must never be used for tuning. Pictures go in STUDIO_LAB_OUT. Exit 0 when the run finished, whatever it found.';

export function newLab(command = "") {
  return {
    command,
    heldOut: [],
    seq: {},
    focus: null,
    focusHistory: [],
    criteria: [],
    record: [],
    promises: [],
    references: [],
    rules: [],
    candidates: [],
    findings: [],
    lenses: [],
    checkpoints: [],
    milestones: [],
  };
}

const failures = (split) => (split ? split.total - split.passed : 0);
const ratio = (split) => (split ? `${split.passed}/${split.total}` : "");

/** Sums the misses across checks, per split. */
export function totals(cp) {
  const sum = (key) => {
    const known = (cp.checks || []).filter((c) => c[key]);
    return known.length ? { failed: known.reduce((n, c) => n + failures(c[key]), 0), runs: known.reduce((n, c) => n + c[key].total, 0) } : null;
  };
  return { dev: sum("dev"), heldOut: sum("heldOut") };
}

export function installLab(Studio, { StudioError, modelFamily, threadIdOf }) {
  const { fail, text, maybe, oneOf } = helpers(StudioError);
  const seq = (run, key) => {
    run.lab.seq[key] = (run.lab.seq[key] || 0) + 1;
    return `${key}${run.lab.seq[key]}`;
  };
  const token = () => crypto.randomBytes(18).toString("base64url");

  function parseReport(raw) {
    let data;
    try {
      data = JSON.parse(raw.replace(/^\uFEFF/, ""));
    } catch (error) {
      fail(`The lab report is not valid JSON: ${error.message}`);
    }
    if (!data || typeof data !== "object") fail("The lab report must be a JSON object.");
    const split = (v, where) => {
      if (v == null) return null;
      const ok = Number.isInteger(v.passed) && Number.isInteger(v.total) && v.passed >= 0 && v.total > 0 && v.passed <= v.total;
      return ok ? { passed: v.passed, total: v.total } : fail(`${where} needs whole numbers with passed between 0 and total.`);
    };
    const lineup = list(data.lineup).slice(0, 80).map((x, i) => {
      const name = text(x?.name, `lineup[${i}].name`, { max: 120 });
      const expect = oneOf(x.expect, ["pass", "fail"], `lineup "${name}" expect`);
      const result = oneOf(x.result, ["pass", "fail"], `lineup "${name}" result`);
      const failed = list(x.failed).map((f) => String(f).slice(0, 120)).slice(0, 40);
      const target = maybe(x.target, `lineup "${name}" target`, 120);
      const sorted = expect === "pass" ? result === "pass" : result === "fail" && (!target || failed.includes(target));
      return { name, expect, result, failed, ...(target && { target }), sorted };
    });
    const checksOut = list(data.checks).slice(0, 120).map((c, i) => {
      const name = text(c?.name, `checks[${i}].name`, { max: 120 });
      return { name, dev: split(c.dev, `check "${name}" dev`), heldOut: split(c.heldOut, `check "${name}" heldOut`) };
    });
    const promises = list(data.promises).slice(0, 40).map((p, i) => {
      if (typeof p?.held !== "boolean") fail(`promises[${i}].held must be true or false.`);
      return { id: text(p.id, `promises[${i}].id`, { max: 40 }), held: p.held, value: p.value == null ? "" : String(p.value).slice(0, 160) };
    });
    const constants = list(data.constants).slice(0, 3000).map((c) => ({ name: String(c?.name ?? "").slice(0, 120), source: String(c?.source ?? "").trim().slice(0, 120) }));
    const pictures = list(data.pictures).slice(0, 12).map((p, i) => ({ path: text(p?.path, `pictures[${i}].path`, { max: 400 }), caption: maybe(p.caption, "caption", 160) }));
    return { lineup, checks: checksOut, promises, constants, pictures };
  }

  function sourcing(run, constants) {
    const refs = new Set(run.lab.references.map((r) => r.id));
    const out = { total: constants.length, sourced: 0, taste: 0, tuned: 0, unsourced: 0, missing: [] };
    for (const c of constants) {
      const s = c.source.toLowerCase();
      if (refs.has(c.source)) out.sourced++;
      else if (s === "taste") out.taste++;
      else if (s === "tuned") out.tuned++;
      else {
        out.unsourced++;
        if (out.missing.length < 12) out.missing.push(c.source ? `${c.name} (cites ${c.source}, which is not a reference)` : c.name);
      }
    }
    return out;
  }

  const methods = {
    labRun(id) {
      const run = this.live(id);
      if (run.mode !== "lab") fail("This is a Work run. Lab tools only work on a Lab run.", 409);
      return run;
    },

    activeMilestone(run) {
      return run.lab.milestones.find((m) => ACTIVE_MILESTONE.includes(m.status)) || null;
    },

    lastTrusted(run, before) {
      return run.lab.checkpoints.findLast((c) => c.trusted && c.id !== before);
    },

    /** Every frozen file a lab run can show, so the dashboard can serve them. */
    labArtifacts(run) {
      const L = run.lab;
      return [
        ...L.checkpoints.flatMap((c) => c.pictures || []),
        ...L.references.flatMap((r) => r.files || []),
        ...run.decisions.filter((d) => d.kind === "compare").flatMap((d) => d.variants.flatMap((v) => v.artifacts)),
      ];
    },

    labStart(run, input, actor) {
      const usual = this.config.labCommand || "";
      const asked = input.labCommand === undefined ? usual : maybe(input.labCommand, "labCommand", 500);
      if (actor === "human" || asked === usual) run.lab.command = asked;
      else this.proposeChecker(run, asked);
    },

    proposeChecker(run, command) {
      const usual = this.config.labCommand || "";
      this.replaceDecisions(run, ["checker"]);
      if (command === usual && command) {
        run.lab.command = command;
        this.event(run, "checker", `Lab check set to the usual command`, "builder");
        return null;
      }
      return this.decide(run, {
        kind: "checker",
        title: "Use this lab check?",
        detail: command
          ? "Studio runs this command on a clean copy of each checkpoint commit. Read it before you agree: it runs with your rights."
          : "The researcher proposes running without a lab check. Studio can then not tell a good result from a bad one by itself.",
        proposal: { command, ...(usual && { usual }) },
        needsClick: command ? "it lets Studio run a new command on this PC." : "",
        blocking: false,
        by: "builder",
        options: [
          { id: "use", label: command ? "Use this command" : "Run without a check", effect: "Studio runs it on each checkpoint." },
          { id: "no", label: "Not this", effect: "Sends your note to the researcher.", needsText: true },
        ],
        recommended: "use",
      });
    },

    // The researcher's notebook

    async note(id, input) {
      return this.exclusive(id, async () => {
        const run = this.labRun(id);
        if (run.status === "done") fail("This lab is closed.", 409);
        const L = run.lab;
        const kind = oneOf(input.kind, ["focus", "criteria", "checker", "reference", "rule", "candidate", "finding", "lens", "said", "response"], "kind");
        const upsert = (items, prefix) => {
          if (!input.id) return null;
          return items.find((x) => x.id === input.id) || fail(`No ${prefix} called ${input.id}. Leave id out to add one.`);
        };
        let out = {};
        switch (kind) {
          case "focus": {
            const focus = {
              now: text(input.now, "now (what this stage is for)", { min: 10, max: 300 }),
              doneWhen: text(input.doneWhen, "doneWhen (how the lead will see it is done)", { min: 10, max: 300 }),
              unlocks: text(input.unlocks, "unlocks (what a yes lets you do next)", { min: 5, max: 300 }),
              at: now(),
            };
            if (L.focus) L.focusHistory = [...L.focusHistory, L.focus].slice(-20);
            L.focus = focus;
            this.event(run, "focus", `Focus: ${focus.now}`, "builder");
            break;
          }
          case "criteria": {
            const items = list(input.criteria).map((c, i) => ({
              id: `c${i + 1}`,
              name: text(c?.name, `criteria[${i}].name`, { min: 3, max: 60 }),
              question: text(c?.question, `criteria[${i}].question`, { min: 10, max: 240 }),
            }));
            if (items.length < 2 || items.length > 8) fail("Give two to eight criteria, each with the question it asks.");
            this.replaceDecisions(run, ["criteria"]);
            const d = this.decide(run, {
              kind: "criteria",
              title: "Agree how every idea is judged",
              detail: "Every rule, candidate and milestone is weighed against these. You can change them later.",
              proposal: { criteria: items },
              relayable: true,
              blocking: false,
              by: "builder",
              options: [
                { id: "agree", label: "Agree", effect: "Records these as the criteria." },
                { id: "change", label: "Change them", effect: "Sends your note to the researcher.", needsText: true },
              ],
              recommended: "agree",
            });
            out = { decisionId: d.id };
            break;
          }
          case "checker": {
            const d = this.proposeChecker(run, maybe(input.command, "command", 500));
            out = d ? { decisionId: d.id, waiting: "The lead must click to agree a new command." } : { command: L.command };
            break;
          }
          case "reference": {
            const item = upsert(L.references, "reference") || { id: seq(run, "ref"), at: now(), files: [] };
            const files = [];
            for (const f of list(input.files).slice(0, 8)) {
              const given = typeof f === "string" ? { path: f } : f || {};
              const kept = await checks
                .snapshot(run.repoPath, text(given.path, "file path", { max: 500 }), path.join(this.dir(run), "evidence"))
                .catch((error) => fail(error.message));
              files.push({ ...kept, caption: maybe(given.caption, "caption", 160) });
            }
            Object.assign(item, {
              title: input.title === undefined && item.title ? item.title : text(input.title, "title", { min: 4, max: 160 }),
              type: oneOf(input.type || item.type || "data", ["data", "visual", "paper", "site", "other"], "type"),
              source: input.source === undefined && item.source ? item.source : text(input.source, "source (a link or a file path)", { min: 4, max: 400 }),
              supports: input.supports === undefined && item.supports ? item.supports : text(input.supports, "supports (what it lets us judge)", { min: 8, max: 400 }),
              numbers: input.numbers === undefined ? item.numbers || [] : list(input.numbers).slice(0, 40).map((n, i) => ({
                name: text(n?.name, `numbers[${i}].name`, { max: 120 }),
                value: text(String(n?.value ?? ""), `numbers[${i}].value`, { max: 120 }),
              })),
              files: [...item.files, ...files].slice(-12),
              updatedAt: now(),
            });
            if (!L.references.includes(item)) {
              L.references.push(item);
              this.event(run, "reference", `Reference added: ${item.title}`, "builder");
            }
            out = { id: item.id };
            break;
          }
          case "rule": {
            const item = upsert(L.rules, "rule") || { id: seq(run, "rule"), at: now(), status: "trying" };
            const before = item.status;
            const status = oneOf(input.status || item.status, ["trying", "kept", "cut"], "status");
            Object.assign(item, {
              name: input.name === undefined && item.name ? item.name : text(input.name, "name", { min: 3, max: 120 }),
              purpose: input.purpose === undefined && item.purpose ? item.purpose : text(input.purpose, "purpose (what it should produce)", { min: 10, max: 400 }),
              status,
              ablation: input.ablation === undefined ? item.ablation || "" : maybe(input.ablation, "ablation", 600),
              reason: input.reason === undefined ? item.reason || "" : maybe(input.reason, "reason", 400),
              updatedAt: now(),
            });
            if (status === "kept" && item.ablation.length < 15)
              fail("A rule is kept only once removing it showed what it does: give ablation, with the numbers from that run.");
            if (status === "cut" && item.reason.length < 8) fail("Say why the rule was cut: give reason.");
            if (!L.rules.includes(item)) L.rules.push(item);
            if (before !== status || !input.id) this.event(run, "rule", `${{ trying: "Trying", kept: "Kept", cut: "Cut" }[status]} rule: ${item.name}`, "builder");
            out = { id: item.id };
            break;
          }
          case "candidate": {
            const item = upsert(L.candidates, "candidate") || { id: seq(run, "cand"), at: now(), status: "trying" };
            const status = oneOf(input.status || item.status, ["trying", "leading", "fallback", "dropped"], "status");
            Object.assign(item, {
              name: input.name === undefined && item.name ? item.name : text(input.name, "name", { min: 2, max: 80 }),
              idea: input.idea === undefined && item.idea ? item.idea : text(input.idea, "idea (how it works)", { min: 10, max: 500 }),
              why: input.why === undefined ? item.why || "" : maybe(input.why, "why", 500),
              status,
              updatedAt: now(),
            });
            if (status === "leading") for (const c of L.candidates) if (c !== item && c.status === "leading") c.status = "fallback";
            if (!L.candidates.includes(item)) L.candidates.push(item);
            this.event(run, "candidate", `${item.name}: ${status}`, "builder");
            out = { id: item.id };
            break;
          }
          case "finding": {
            const basis = text(input.basis, "basis (a checkpoint ID, a reference ID, or the side run you measured)", { min: 3, max: 300 });
            const cited = basis.match(/^(cp|ref)\d+$/)?.[0];
            if (cited && ![...L.checkpoints, ...L.references].some((x) => x.id === cited)) fail(`${cited} does not exist.`);
            const item = {
              id: seq(run, "f"),
              at: now(),
              title: text(input.title, "title (what you learned, in one line)", { min: 10, max: 200 }),
              measured: text(input.measured, "measured (the numbers behind it)", { min: 10, max: 900 }),
              basis,
              changes: maybe(input.changes, "changes", 300),
            };
            L.findings.push(item);
            if (L.findings.length > 200) L.findings.shift();
            this.event(run, "finding", item.title, "builder");
            out = { id: item.id };
            break;
          }
          case "said": {
            const entry = this.addRecord(run, input, "relayed");
            out = { id: entry.id, ...(entry.promiseId && { promiseId: entry.promiseId }) };
            break;
          }
          case "response":
            out = await this.respondNow(run, input);
            break;
          case "lens": {
            const lens = L.lenses.find((l) => l.id === input.id) || fail(`No lens called ${input.id}.`);
            if (["covered", "dropped"].includes(lens.status)) fail(`That lens is ${lens.status}.`, 409);
            Object.assign(lens, {
              check: text(input.check, "check (the check's name in the lab report)", { max: 120 }),
              badExample: text(input.badExample, "badExample (the lineup entry that lacks what the lead saw)", { max: 120 }),
              status: "named",
            });
            out = { id: lens.id, next: "Studio confirms it at the next trusted lab check: the bad example must fail on this check." };
            break;
          }
        }
        this.touch(run);
        this.save(run);
        this.dispatch();
        return { ...out, ...this.unread(run) };
      });
    },

    labRecord(id, input, actor) {
      this.needHuman(actor);
      const run = this.labRun(id);
      const entry = this.addRecord(run, input, "lead");
      this.message(run, `I recorded a decision. ${entry.topic}: ${entry.decision}${entry.why ? ` Why: ${entry.why}` : ""}`, "answer");
      this.save(run);
      this.dispatch();
      return { id: entry.id };
    },

    addRecord(run, input, by) {
      const L = run.lab;
      const entry = {
        id: seq(run, "rec"),
        at: now(),
        topic: text(input.topic, "topic", { min: 3, max: 120 }),
        decision: text(input.decision, "decision", { min: 3, max: 600 }),
        why: maybe(input.why, "why", 600),
        by,
        status: "active",
      };
      if (by === "relayed") entry.quote = text(input.quote, "quote (the lead's exact words)", { min: 2, max: 1000 });
      const old = input.replaces ? L.record.find((r) => r.id === input.replaces) || fail(`No record entry called ${input.replaces}.`) : null;
      const test = maybe(input.promise, "promise (how a lab check tests it)", 400);
      if (test && test.length < 10) fail("promise needs at least 10 characters: say how the lab check tests it.");
      if (old) Object.assign(old, { status: "replaced", replacedBy: entry.id });
      L.record.push(entry);
      if (test) {
        const promise = { id: seq(run, "p"), at: now(), text: entry.decision, test, by, ...(entry.quote && { quote: entry.quote }), recordId: entry.id, status: "untested" };
        L.promises.push(promise);
        entry.promiseId = promise.id;
        this.event(run, "promise", `New promise: ${promise.text}`, by === "lead" ? "lead" : "relayed");
      } else this.event(run, "recorded", `${entry.topic}: ${entry.decision}`, by === "lead" ? "lead" : "relayed");
      return entry;
    },

    labPromise(id, input, actor) {
      this.needHuman(actor);
      const run = this.labRun(id);
      const entry = this.addRecord(run, { topic: "Promise", decision: input.text, why: input.why, promise: input.test }, "lead");
      if (!entry.promiseId) fail("Say how the lab check should test it.");
      this.message(run, `New promise ${entry.promiseId}: "${entry.decision}". Test it in every lab check as: ${input.test}. Report it in the lab report's promises.`, "answer");
      this.save(run);
      this.dispatch();
      return { id: entry.promiseId };
    },

    labRetire(id, input, actor) {
      this.needHuman(actor);
      const run = this.labRun(id);
      const p = run.lab.promises.find((x) => x.id === input.promiseId && x.status !== "retired") || fail("No such promise.", 404);
      const reason = text(input.reason, "reason", { min: 4, max: 400 });
      Object.assign(p, { status: "retired", retiredAt: now(), reason });
      this.event(run, "promise_retired", `You gave up a promise: ${p.text}`, "lead");
      this.message(run, `I gave up promise ${p.id} ("${p.text}"): ${reason}`, "answer");
      this.save(run);
      this.dispatch();
      return { ok: true };
    },

    labHeldOut(id, input, actor) {
      this.needHuman(actor);
      const run = this.labRun(id);
      const seeds = input.generate
        ? Array.from({ length: Math.min(Math.max(Number(input.generate) || 10, 1), 100) }, () => String(crypto.randomInt(100000, 1000000)))
        : String(input.seeds || "").split(/[\s,;]+/).filter(Boolean);
      if (seeds.some((s) => !/^[\w.-]{1,40}$/.test(s)) || seeds.length > 200) fail("Seeds are letters, digits, dots or dashes, separated by commas. At most 200.");
      run.lab.heldOut = seeds;
      run.lab.heldOutAt = now();
      this.event(run, "heldout", seeds.length ? `You set ${seeds.length} held-out seeds. The researcher never sees them.` : "You cleared the held-out set", "lead");
      if (seeds.length) this.message(run, `The held-out set changed. Your lab check gets ${seeds.length} unseen seeds in STUDIO_LAB_HELDOUT. Report them only as heldOut totals, and never tune on them.`, "answer");
      this.save(run);
      this.dispatch();
      return { count: seeds.length };
    },

    labDropLens(id, input, actor) {
      this.needHuman(actor);
      const run = this.labRun(id);
      const lens = run.lab.lenses.find((l) => l.id === input.lensId && !["covered", "dropped"].includes(l.status)) || fail("No open lens like that.", 404);
      Object.assign(lens, { status: "dropped", reason: maybe(input.reason, "reason", 300) || "The lead said it needs no check" });
      this.message(run, `Lens ${lens.id} needs no check: ${lens.reason}`, "answer");
      this.save(run);
      this.dispatch();
      return { ok: true };
    },

    labClose(id, input, actor) {
      this.needHuman(actor);
      return this.exclusive(id, () => {
        const run = this.labRun(id);
        const summary = maybe(input.summary, "summary", 1000);
        run.status = "done";
        run.doneAt = now();
        run.lab.summary = summary;
        for (const d of this.openDecisions(run)) d.status = "replaced";
        const ms = this.activeMilestone(run);
        if (ms) ms.status = "returned";
        this.event(run, "accepted", "You closed the lab", "lead");
        this.message(run, `The lab is closed.${summary ? ` "${summary}"` : ""} Commit anything left, then stop.`, "answer");
        this.save(run);
        this.dispatch();
        return { status: run.status };
      });
    },

    disputeRecord(run, recordId) {
      const entry = run.lab.record.find((r) => r.id === recordId && r.by === "relayed" && r.status === "active") || fail("Nothing to take back there.", 409);
      entry.status = "disputed";
      for (const p of run.lab.promises) if (p.recordId === entry.id && p.status !== "retired") Object.assign(p, { status: "retired", reason: "The lead never said it" });
      this.event(run, "disputed", `You took back a relayed decision: ${entry.topic}`, "lead");
      this.message(run, `I did not decide "${entry.topic}: ${entry.decision}". Stop acting on it and ask me.`, "answer");
      this.save(run);
      this.dispatch();
      return { status: run.status };
    },

    // The lab check

    async labCheckpoint(id, input) {
      return this.exclusive(id, async () => {
        const run = this.labRun(id);
        if (run.status !== "running") fail(`Cannot run a lab check while the lab is ${run.status}.`, 409);
        const L = run.lab;
        if (!L.command) fail('No lab check is agreed yet. Propose one with studio_note kind "checker".', 409);
        if (L.checkpoints.some((c) => c.status === "checking")) fail("A lab check is already running. Wait for it.", 409);
        if (!(await checks.isRepo(run.repoPath))) fail("The project folder is not a Git repository.");
        const commit = await checks.resolveCommit(run.repoPath, input.commit);
        let worktree = null;
        if (input.worktree) {
          worktree = path.resolve(input.worktree);
          const known = await checks.git(run.repoPath, ["worktree", "list", "--porcelain"]);
          const listed = known.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => path.resolve(l.slice(9)).toLowerCase());
          if (!listed.includes(worktree.toLowerCase())) fail("worktree must be a Git worktree of this project.");
        }
        const cp = {
          id: seq(run, "cp"),
          at: now(),
          commit,
          worktree,
          note: text(input.note, "note (what changed and what you expect to see)", { min: 10, max: 800 }),
          command: L.command,
          heldOutCount: L.heldOut.length,
          status: "checking",
        };
        L.checkpoints.push(cp);
        if (L.checkpoints.length > 80) L.checkpoints.splice(0, L.checkpoints.length - 80);
        this.event(run, "checkpoint_started", `Lab check started on ${short(commit)}`, "builder");
        this.touch(run);
        for (const item of run.outbox) if (item.kind === "wake" && item.state === "pending") item.state = "cancelled";
        this.save(run);
        setImmediate(() => this.runLabCheck(run, cp));
        return { checkpointId: cp.id, commit: short(commit), next: this.next(run).next, ...this.unread(run) };
      });
    },

    async runLabCheck(run, cp) {
      try {
        await this.labCheck(run, cp);
      } catch (error) {
        console.error(`Lab check for ${run.id} ${cp.id} failed:`, error);
        if (cp.status !== "checking" || this.runs.get(run.id) !== run) return;
        Object.assign(cp, { status: "blocked", tail: `Studio hit an error: ${error.message}` });
        this.wakeBuilder(run, "the lab check could not run.");
        this.save(run);
      }
    },

    async labCheck(run, cp) {
      const out = path.join(this.dir(run), "lab", cp.id);
      fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(out, { recursive: true });
      const reportFile = path.join(out, "report.json");
      const result = await checks.verify({
        repo: run.repoPath,
        commit: cp.commit,
        command: cp.command,
        mode: this.config.checkMode,
        worktree: cp.worktree,
        minutes: this.config.checkMinutes,
        include: this.config.checkInclude,
        env: { STUDIO_LAB_OUT: out, STUDIO_LAB_REPORT: reportFile, STUDIO_LAB_HELDOUT: run.lab.heldOut.join(",") },
      });
      let report = null;
      let problem = "";
      const pictures = [];
      if (result.status === "passed") {
        try {
          if (!fs.existsSync(reportFile)) fail("The lab check finished but wrote no report to STUDIO_LAB_REPORT.");
          report = parseReport(fs.readFileSync(reportFile, "utf8"));
          for (const p of report.pictures) {
            const file = path.resolve(out, p.path);
            if (path.relative(out, file).startsWith("..") || !fs.existsSync(file)) fail(`Picture ${p.path} must be a file inside STUDIO_LAB_OUT.`);
            if (!IMAGE.test(file)) fail(`Picture ${p.path} is not a PNG, JPEG, WebP or GIF.`);
            pictures.push({ ...(await checks.freeze(file, path.join(this.dir(run), "evidence"))), caption: p.caption });
          }
        } catch (error) {
          problem = error.message;
        }
      }
      // A milestone waiting for its fixes needs to know whether this commit contains them.
      const ms = this.activeMilestone(run);
      const covers = ms?.status === "recheck" ? await this.contains(run, cp.commit, ms.fixCommits) : false;
      return this.exclusive(run.id, () => {
        if (cp.status !== "checking" || this.runs.get(run.id) !== run) return;
        Object.assign(cp, { seconds: result.seconds, tail: result.tail });
        if (result.status !== "passed" || problem) {
          cp.status = problem ? "blocked" : result.status === "failed" ? "failed" : "blocked";
          if (problem) cp.tail = `${problem}\n\n${result.tail}`.trim();
          this.event(run, "check_failed", cp.status === "failed" ? `The lab check crashed on ${short(cp.commit)}` : `Studio could not read the lab check on ${short(cp.commit)}`, "studio");
          this.wakeBuilder(run, cp.status === "failed" ? "the lab check exited with an error." : "the lab check could not run or wrote no usable report.");
        } else this.settleCheckpoint(run, cp, report, pictures, covers);
        this.save(run);
        this.dispatch();
      });
    },

    async contains(run, commit, fixes = []) {
      for (const fix of fixes) {
        const ok = await checks.git(run.repoPath, ["merge-base", "--is-ancestor", fix, commit]).then(() => true, () => false);
        if (!ok) return false;
      }
      return true;
    },

    settleCheckpoint(run, cp, report, pictures, covers) {
      const L = run.lab;
      const goods = report.lineup.filter((x) => x.expect === "pass");
      const bads = report.lineup.filter((x) => x.expect === "fail");
      const wrong = report.lineup.filter((x) => !x.sorted);
      Object.assign(cp, {
        status: "done",
        lineup: report.lineup,
        checks: report.checks,
        promises: report.promises,
        sourcing: sourcing(run, report.constants),
        pictures,
        trusted: goods.length > 0 && bads.length > 0 && !wrong.length,
      });
      if (!cp.trusted)
        cp.untrustedWhy = !goods.length
          ? "The lineup has no good example that must pass, so a checker that fails everything would look fine."
          : !bads.length
            ? "The lineup has no bad example that must fail, so a checker that passes everything would look fine."
            : `It sorted ${wrong.length} of ${report.lineup.length} lineup entries wrong: ${wrong.slice(0, 5).map((x) => `${x.name} (expected ${x.expect}${x.target ? ` on ${x.target}` : ""}, got ${x.result}${x.failed.length ? `, failed ${x.failed.slice(0, 3).join(", ")}` : ""})`).join("; ")}.`;
      const prev = this.lastTrusted(run, cp.id);
      if (prev) {
        cp.since = prev.id;
        cp.changes = [];
        for (const c of cp.checks) {
          const old = prev.checks.find((x) => x.name === c.name);
          for (const key of ["dev", "heldOut"])
            if (old?.[key] && c[key] && failures(old[key]) !== failures(c[key]))
              cp.changes.push({ name: c.name, split: key, from: ratio(old[key]), to: ratio(c[key]), worse: failures(c[key]) > failures(old[key]) });
        }
      }
      const words = [];
      if (cp.trusted) {
        for (const p of L.promises.filter((x) => x.status !== "retired")) {
          const r = report.promises.find((x) => x.id === p.id);
          const before = p.status;
          p.status = !r ? "untested" : r.held ? "held" : "broken";
          p.value = r?.value || "";
          p.checkpointId = cp.id;
          if (p.status === "broken" && before !== "broken") {
            p.brokeAt = cp.id;
            p.wasHeld = before === "held";
            this.event(run, "promise_broken", `A promise broke on ${short(cp.commit)}: ${p.text}`, "studio");
            words.push(`promise ${p.id} broke`);
          }
          if (p.status === "held" && before === "broken") this.event(run, "promise_kept", `A promise holds again: ${p.text}`, "studio");
        }
        for (const lens of L.lenses.filter((l) => l.status === "named")) {
          const bad = report.lineup.find((x) => x.name === lens.badExample);
          const hasCheck = report.checks.some((c) => c.name === lens.check) || report.lineup.some((x) => x.failed.includes(lens.check));
          if (bad && bad.expect === "fail" && bad.target === lens.check && bad.sorted && hasCheck) {
            Object.assign(lens, { status: "covered", coveredAt: cp.id });
            this.event(run, "lens_covered", `What you saw is now a check: ${lens.check}`, "studio");
          } else lens.problem = !bad ? `No lineup entry called "${lens.badExample}".` : bad.target !== lens.check ? `"${lens.badExample}" must name "${lens.check}" as its target.` : !bad.sorted ? `"${lens.badExample}" did not fail on "${lens.check}".` : `No check called "${lens.check}".`;
        }
      }
      const t = totals(cp);
      const line = [
        `lineup ${report.lineup.filter((x) => x.sorted).length}/${report.lineup.length} sorted${cp.trusted ? "" : ", so the checker is not trusted"}`,
        t.dev && `${t.dev.failed} misses in ${t.dev.runs} development runs`,
        t.heldOut && `${t.heldOut.failed} misses in ${t.heldOut.runs} held-out runs`,
      ].filter(Boolean).join("; ");
      this.event(run, "checkpoint", `Lab check ${cp.id} on ${short(cp.commit)}: ${line}`, "studio", { checkpointId: cp.id });
      const ms = this.activeMilestone(run);
      if (cp.trusted && ms?.status === "recheck" && covers) this.toLead(run, ms, cp);
      this.wakeBuilder(run, `lab check ${cp.id} finished: ${line}${words.length ? `; ${words.join(", ")}` : ""}.`);
    },

    // Pick by eye

    async compare(id, input) {
      return this.exclusive(id, async () => {
        const run = this.labRun(id);
        if (run.status !== "running") fail(`The lab is ${run.status}.`, 409);
        if (this.openDecisions(run).filter((d) => d.kind === "compare").length >= 2) fail("Two comparisons are already waiting for the lead.", 409);
        const variants = list(input.variants);
        if (variants.length < 2 || variants.length > 4) fail("Show two to four variants.");
        const names = variants.map((v, i) => text(v?.name, `variants[${i}].name`, { max: 80 }));
        if (new Set(names).size !== names.length) fail("Variant names must differ.");
        const counts = variants.map((v) => list(v.images).length);
        if (counts.some((n) => n < 1 || n > 6) || new Set(counts).size > 1) fail("Give every variant the same number of pictures, one to six, taken the same way.");
        const prefer = maybe(input.checksPrefer, "checksPrefer", 80);
        if (prefer && !names.includes(prefer)) fail("checksPrefer must be one of the variant names.");
        const order = variants.map((v, i) => [crypto.randomInt(1 << 30), i]).sort((a, b) => a[0] - b[0]).map(([, i]) => i);
        const shown = [];
        for (const [slot, i] of order.entries()) {
          const v = variants[i];
          const artifacts = [];
          for (const img of list(v.images)) {
            const given = typeof img === "string" ? { path: img } : img || {};
            const file = text(given.path, "image path", { max: 500 });
            if (!IMAGE.test(file)) fail(`${file} is not a PNG, JPEG, WebP or GIF.`);
            const kept = await checks.snapshot(run.repoPath, file, path.join(this.dir(run), "evidence")).catch((error) => fail(error.message));
            // A neutral name, so the file name cannot give the variant away.
            artifacts.push({ ...kept, name: `${LETTERS[slot]}-${artifacts.length + 1}${path.extname(kept.name).toLowerCase()}`, caption: maybe(given.caption, "caption", 160) });
          }
          shown.push({ letter: LETTERS[slot], name: names[i], score: maybe(v.score, "score", 200), artifacts });
        }
        const decision = this.decide(run, {
          kind: "compare",
          title: text(input.question, "question (what the lead should judge)", { min: 8, max: 200 }),
          detail: text(input.same, "same (what is identical across the variants, such as seeds and camera)", { min: 8, max: 400 }),
          variants: shown,
          checksPrefer: prefer,
          blocking: false,
          by: "builder",
          options: [
            ...shown.map((v) => ({ id: v.letter, label: `${v.letter} looks right`, effect: "Reveals the names. Your reason becomes a check the lab must learn.", needsText: true })),
            { id: "none", label: "None of these", effect: "Reveals the names and sends your reason to the researcher.", needsText: true },
          ],
        });
        this.touch(run);
        this.save(run);
        return { compareId: decision.id, next: "Tell the lead in one line that a blind comparison is waiting in Studio. Do not say which variant is which, then carry on." };
      });
    },

    // Milestones and reviewers

    async milestone(id, input) {
      return this.exclusive(id, async () => {
        const run = this.labRun(id);
        if (run.status !== "running") fail(`The lab is ${run.status}.`, 409);
        const L = run.lab;
        const busy = this.activeMilestone(run);
        if (busy) fail(`"${busy.title}" is still ${busy.status === "with_lead" ? "with the lead" : "under review"}.`, 409);
        const broken = L.promises.find((p) => p.status === "broken");
        if (broken) fail(`Promise ${broken.id} is broken ("${broken.text}"). Fix it, or ask the lead to give it up, before a review.`, 409);
        const commit = await checks.resolveCommit(run.repoPath, input.commit);
        const cp = L.checkpoints.findLast((c) => c.commit === commit && c.status === "done");
        if (L.command && !cp) fail(`Run studio_checkpoint on ${short(commit)} first. Reviewers judge a commit together with Studio's own lab check of it.`, 409);
        if (cp && !cp.trusted) fail(`The lab check of ${short(commit)} is not trusted: ${cp.untrustedWhy}`, 409);
        const claims = list(input.claims).map((c, i) => text(c, `claims[${i}]`, { min: 10, max: 300 }));
        if (!claims.length || claims.length > 8) fail("Give one to eight claims: what you say this stage achieved.");
        const passed = L.milestones.findLast((m) => m.status === "passed");
        const ms = {
          id: seq(run, "ms"),
          at: now(),
          title: text(input.title, "title (what is ready)", { min: 8, max: 160 }),
          nextStep: text(input.nextStep, "nextStep (what comes after this)", { min: 8, max: 300 }),
          claims,
          knownGaps: text(input.knownGaps, 'knownGaps (write "none known" only if you looked)', { min: 4, max: 1200 }),
          commit,
          base: passed?.commit || run.baseCommit,
          checkpointId: cp?.id || null,
          status: "reviewing",
          reviews: [],
        };
        const models = this.config.reviewers?.length ? this.config.reviewers : [this.config.critic || null];
        const lenses = models.length === 1 ? ["general"] : ["evidence", "readiness", ...models.slice(2).map(() => "general")];
        ms.reviews = models.map((m, i) => ({ id: `${ms.id}-r${i + 1}`, lens: lenses[i], model: m?.model || "", status: "launching", token: token(), launchedAt: now() }));
        L.milestones.push(ms);
        for (const [i, review] of ms.reviews.entries()) this.launchReviewer(run, ms, review, models[i]);
        this.event(run, "milestone", `Asked for a review: ${ms.title}`, "builder");
        this.touch(run);
        this.save(run);
        this.dispatch();
        return { milestoneId: ms.id, reviewers: ms.reviews.length, next: "Reviewers start in fresh threads. Do not brief them. Keep working: their findings come back through studio_next." };
      });
    },

    launchReviewer(run, ms, review, model) {
      for (const item of run.outbox)
        if (item.kind === "launch_reviewer" && item.reviewId === review.id && ["pending", "claimed", "failed", "held"].includes(item.state)) item.state = "cancelled";
      Object.assign(review, { status: "launching", token: token(), launchedAt: now() });
      for (const key of ["threadId", "link", "openedAt", "startedByBuilder", "launchedByStudio"]) delete review[key];
      this.push(run, "launch_reviewer", "t3_thread_launch", {
        title: `Review · ${run.title} · ${ms.title}`.slice(0, 120),
        message: reviewerPrompt(run, ms, review),
        ...this.place(run, model || (review.model ? { model: review.model } : null)),
      }, { milestoneId: ms.id, reviewId: review.id });
    },

    reviewByToken(run, given) {
      for (const ms of run.lab.milestones)
        for (const review of ms.reviews) if (given && review.token === given) return { ms, review };
      fail("That token does not match a review in progress. It may have been replaced.", 403);
    },

    async labPacket(run, given) {
      const { ms, review } = this.reviewByToken(run, given);
      if (ms.status !== "reviewing" || !["launching", "reading"].includes(review.status)) fail(`This review is ${review.status}. Stop here.`, 409);
      review.openedAt ||= now();
      review.status = "reading";
      this.save(run);
      const L = run.lab;
      const cp = L.checkpoints.find((c) => c.id === ms.checkpointId);
      const evidence = (a) => ({ id: a.id, caption: a.caption || a.name, path: path.join(this.dir(run), "evidence", a.file) });
      const earlier = L.milestones.filter((m) => m !== ms && m.reviews.some((r) => r.findings?.length)).slice(-2);
      return {
        role: "reviewer",
        lens: LENSES[review.lens],
        goal: run.goal,
        criteria: L.criteria,
        focus: L.focus,
        milestone: { title: ms.title, nextStep: ms.nextStep, claims: ms.claims, knownGaps: ms.knownGaps },
        repo: run.repoPath,
        commit: ms.commit,
        diff: ms.base ? `git diff ${ms.base} ${ms.commit}` : `git show ${ms.commit}`,
        diffSize: ms.base ? await checks.diffStat(run.repoPath, ms.base, ms.commit) : "",
        decided: L.record.filter((r) => r.status === "active").map(({ id, topic, decision, why, by, quote }) => ({ id, topic, decision, ...(why && { why }), by, ...(quote && { quote }) })),
        promises: L.promises.filter((p) => p.status !== "retired").map(({ id, text: said, test, status, value }) => ({ id, promise: said, test, status, ...(value && { value }) })),
        rules: L.rules.map(({ id, name, purpose, status, ablation, reason }) => ({ id, name, purpose, status, ...(ablation && { ablation }), ...(reason && { reason }) })),
        candidates: L.candidates.map(({ name, idea, status, why }) => ({ name, idea, status, ...(why && { why }) })),
        findings: L.findings.slice(-40).map(({ id, title, measured, basis }) => ({ id, title, measured, basis })),
        references: L.references.map((r) => ({ id: r.id, title: r.title, type: r.type, source: r.source, supports: r.supports, numbers: r.numbers, files: r.files.map(evidence) })),
        labCheck: cp
          ? {
              id: cp.id,
              ranBy: "Studio, on a clean copy of this commit",
              lineup: cp.lineup,
              checks: cp.checks,
              changesSincePreviousTrusted: cp.changes || [],
              constants: cp.sourcing,
              pictures: cp.pictures.map(evidence),
              heldOut: cp.heldOutCount ? `${cp.heldOutCount} seeds the researcher never saw; only totals are reported` : "No held-out set was used",
            }
          : "No lab check is agreed for this lab, so nothing here was run by Studio. Weigh every number accordingly.",
        openLenses: L.lenses.filter((l) => !["covered", "dropped"].includes(l.status)).map(({ observation, check, badExample, status }) => ({ observation, status, ...(check && { check, badExample }) })),
        earlierReviews: earlier.map((m) => ({
          title: m.title,
          outcome: m.status,
          findings: m.reviews.flatMap((r) => r.findings || []).map(({ title, kind, response }) => ({ title, kind, response: response ? `${response.answer}: ${response.detail}` : "none" })),
        })),
        note: "Studio ran the lab check itself. The researcher made everything else here, so confirm the pictures and numbers match the commit. You may run read-only commands or the lab check in a temporary copy.",
      };
    },

    review(id, input) {
      return this.exclusive(id, () => {
        const run = this.labRun(id);
        if (run.status === "paused") fail("The lab is paused. Stop here. A fresh reviewer starts when it resumes.", 409);
        const { ms, review } = this.reviewByToken(run, input.token);
        if (ms.status !== "reviewing" || review.status !== "reading") fail(review.status === "launching" ? "Open the packet first with studio_packet." : `This review is ${review.status}. Stop here.`, 409);
        const given = threadIdOf(input.threadId);
        if (given && review.threadId && given !== review.threadId) fail("Studio started a different thread for this review.", 403);
        const threadId = review.threadId || given;
        if (threadId && run.members.some((m) => m.role !== "critic" && m.threadId === threadId)) fail("A reviewer must be a different thread from the researcher and scouts.", 403);
        if (threadId && run.lab.milestones.some((m) => m.reviews.some((r) => r !== review && r.threadId === threadId && r.status === "done")))
          fail("This thread already reviewed a milestone. Each review needs a fresh thread.", 403);
        const model = review.model || text(input.model, "model", { max: 100 });
        const findings = list(input.findings).slice(0, 12).map((f, i) => ({
          id: `${review.id}-f${i + 1}`,
          title: text(f?.title, `findings[${i}].title`, { min: 8, max: 200 }),
          kind: oneOf(f.kind, ["bug", "overclaim", "gap", "doubt", "suggestion"], `findings[${i}].kind`),
          severity: oneOf(f.severity || "medium", ["high", "medium", "low"], `findings[${i}].severity`),
          detail: text(f.detail, `findings[${i}].detail`, { min: 20, max: 1200 }),
          evidence: maybe(f.evidence, `findings[${i}].evidence`, 600),
          response: null,
        }));
        const builder = this.builder(run);
        Object.assign(review, {
          status: "done",
          doneAt: now(),
          threadId,
          model,
          family: modelFamily(model),
          sameFamily: Boolean(builder?.model) && modelFamily(builder.model) === modelFamily(model),
          familyUnknown: !builder?.model,
          startedByBuilder: Boolean(review.startedByBuilder) || !review.launchedByStudio,
          ready: oneOf(input.ready, ["yes", "with_fixes", "no"], "ready"),
          approach: oneOf(input.approach, ["sound", "doubtful"], "approach"),
          summary: text(input.summary, "summary", { min: 20, max: 1500 }),
          findings,
        });
        review.weak = review.sameFamily || review.familyUnknown || review.startedByBuilder;
        const member = this.join(run, "critic", { threadId, link: input.link || review.link, model });
        member.leftAt = now();
        this.event(run, "reviewed", `A reviewer (${review.family}) finished "${ms.title}": ${{ yes: "ready", with_fixes: "ready once fixed", no: "not ready" }[review.ready]}, ${findings.length} finding${findings.length === 1 ? "" : "s"}${review.approach === "doubtful" ? ", doubts the approach" : ""}`, "critic");
        this.advance(run, ms);
        this.save(run);
        this.dispatch();
        return { recorded: true, next: "Your review is recorded. Stop here: do not fix anything or contact the researcher." };
      });
    },

    /** Moves a milestone on once every reviewer has spoken and every finding has an answer. */
    advance(run, ms) {
      if (ms.reviews.some((r) => ["launching", "reading"].includes(r.status))) return;
      const findings = ms.reviews.flatMap((r) => r.findings || []);
      if (findings.some((f) => !f.response)) {
        if (ms.status !== "responding") {
          ms.status = "responding";
          this.wakeBuilder(run, `the reviewers finished "${ms.title}". Answer each finding.`);
        }
        return;
      }
      ms.fixCommits = [...new Set(findings.filter((f) => f.response.answer === "fixed").map((f) => f.response.commit))];
      if (!ms.fixCommits.length) return this.toLead(run, ms, run.lab.checkpoints.find((c) => c.id === ms.checkpointId));
      ms.status = "recheck";
      this.wakeBuilder(run, `every finding on "${ms.title}" has an answer. Run studio_checkpoint on a commit that contains your fixes.`);
    },

    toLead(run, ms, cp) {
      ms.status = "with_lead";
      ms.finalCheckpoint = cp?.id || null;
      const reviews = ms.reviews.filter((r) => r.status === "done");
      const doubts = reviews.filter((r) => r.approach === "doubtful" || r.ready === "no");
      const askLead = reviews.flatMap((r) => r.findings).filter((f) => f.response?.answer === "for_lead");
      this.decide(run, {
        kind: "milestone",
        title: `Milestone: ${ms.title}`,
        detail: [
          `Next step: ${ms.nextStep}`,
          reviews.length ? `${reviews.length} reviewer${reviews.length > 1 ? "s" : ""}: ${reviews.map((r) => `${r.family} says ${{ yes: "ready", with_fixes: "ready once fixed", no: "not ready" }[r.ready]}`).join("; ")}.` : "No reviewer answered.",
          doubts.length && `Doubts: ${doubts.map((r) => r.summary).join(" ")}`,
          askLead.length && `${askLead.length} finding${askLead.length > 1 ? "s are" : " is"} yours to decide.`,
          `Known gaps: ${ms.knownGaps}`,
        ].filter(Boolean).join("\n"),
        milestoneId: ms.id,
        blocking: false,
        options: [
          { id: "pass", label: "Mark it passed", effect: "Records the milestone as passed. The researcher moves on to the next step." },
          { id: "back", label: "Not yet", effect: "Your note goes to the researcher, who keeps working.", needsText: true },
        ],
        recommended: doubts.length || askLead.length ? "" : "pass",
      });
      this.wakeBuilder(run, `"${ms.title}" is with the lead now.`);
    },

    /** The researcher answers one reviewer finding. */
    async respondNow(run, input) {
        const ms = this.activeMilestone(run);
        if (ms?.status !== "responding") fail("No review findings are waiting for an answer.", 409);
        const finding = ms.reviews.flatMap((r) => r.findings || []).find((f) => f.id === input.findingId) || fail(`No finding called ${input.findingId}.`, 404);
        const answer = oneOf(input.answer, ["fixed", "disproved", "accepted", "for_lead"], "answer");
        const response = { answer, detail: text(input.detail, "detail (what you did or measured)", { min: 15, max: 900 }), at: now() };
        if (answer === "fixed") response.commit = await checks.resolveCommit(run.repoPath, input.commit);
        finding.response = response;
        const before = ms.status;
        this.advance(run, ms);
        // Fixes may already be covered by a trusted check the researcher ran before answering.
        if (ms.status === "recheck" && before !== "recheck") {
          const cp = this.lastTrusted(run);
          if (cp && (await this.contains(run, cp.commit, ms.fixCommits))) this.toLead(run, ms, cp);
        }
        const left = ms.reviews.flatMap((r) => r.findings || []).filter((f) => !f.response).length;
        return { left, next: this.next(run).next };
    },

    // Answers from the lead

    labAnswer(run, decision, option, note) {
      const L = run.lab;
      const said = note ? ` Note: "${note}"` : "";
      const tell = (body) => this.message(run, body, "answer");
      const by = decision.via === "chat" ? "relayed" : "lead";
      switch (decision.kind) {
        case "question": {
          L.record.push({ id: seq(run, "rec"), at: now(), topic: decision.title, decision: `${option.label}${note ? `. ${note}` : ""}`, by, ...(decision.quote && { quote: decision.quote }), status: "active", decisionId: decision.id });
          return tell(`Answer to "${decision.title}": ${option.label}.${said}`);
        }
        case "criteria":
          if (option.id === "change") return tell(`Change the proposed criteria: "${note}"`);
          L.criteria = decision.proposal.criteria;
          this.event(run, "criteria", `Criteria agreed: ${L.criteria.map((c) => c.name).join(", ")}`, by);
          return tell(`The criteria are agreed. Weigh every rule and candidate against them.${said}`);
        case "checker":
          if (option.id === "no") return tell(`Do not use that lab check: "${note}"`);
          L.command = decision.proposal.command;
          this.event(run, "checker", L.command ? "You agreed the lab check" : "You agreed to run without a lab check", "lead");
          return tell(`${L.command ? "The lab check is agreed. Build the lineup, then run studio_checkpoint." : "There is no lab check."}${said}`);
        case "compare": {
          decision.revealed = true;
          const picked = decision.variants.find((v) => v.letter === option.id);
          const disagree = Boolean(picked && decision.checksPrefer && decision.checksPrefer !== picked.name);
          decision.disagree = disagree;
          L.record.push({ id: seq(run, "rec"), at: now(), topic: `By eye: ${decision.title}`, decision: picked ? `${picked.name} looks right` : "None of the variants looks right", why: note, by: "lead", status: "active", decisionId: decision.id });
          const lens = { id: seq(run, "lens"), at: now(), compareId: decision.id, observation: note, picked: picked?.name || "", status: "open" };
          L.lenses.push(lens);
          this.event(run, "picked", `You picked ${picked ? `${option.id} (${picked.name})` : "none"} by eye${disagree ? `, where the checks preferred ${decision.checksPrefer}` : ""}`, "lead");
          return tell(
            `Blind comparison "${decision.title}": the lead picked ${picked ? `${option.id}, which was ${picked.name}` : "none of them"}. Their reason: "${note}".` +
              (disagree ? ` Your checks preferred ${decision.checksPrefer}, so they miss what the lead saw.` : "") +
              ` Turn the reason into a check plus a bad example that lacks it, add both to the lineup, and record them with studio_note kind "lens", id "${lens.id}".`,
          );
        }
        case "milestone": {
          const ms = L.milestones.find((m) => m.id === decision.milestoneId);
          if (!ms || ms.status !== "with_lead") fail("That milestone is no longer waiting for you.", 409);
          ms.status = option.id === "pass" ? "passed" : "returned";
          ms.decidedAt = now();
          ms.leadNote = note;
          L.record.push({ id: seq(run, "rec"), at: now(), topic: `Milestone: ${ms.title}`, decision: option.id === "pass" ? "Passed" : "Not yet", why: note, by: "lead", status: "active", decisionId: decision.id });
          this.event(run, option.id === "pass" ? "milestone_passed" : "milestone_back", option.id === "pass" ? `Milestone passed: ${ms.title}` : `Milestone sent back: ${ms.title}`, "lead");
          return tell(option.id === "pass" ? `"${ms.title}" passed. Next step: ${ms.nextStep}. Set the new focus with studio_note kind "focus".${said}` : `"${ms.title}" is not there yet: "${note}"`);
        }
        case "reviewer": {
          const ms = L.milestones.find((m) => m.id === decision.milestoneId);
          if (ms?.status !== "reviewing") return;
          const quiet = ms.reviews.filter((r) => ["launching", "reading"].includes(r.status));
          if (option.id === "relaunch") {
            const models = this.config.reviewers?.length ? this.config.reviewers : [this.config.critic || null];
            for (const r of quiet) this.launchReviewer(run, ms, r, models[ms.reviews.indexOf(r)] || null);
          } else {
            for (const r of quiet) Object.assign(r, { status: "dropped", token: token() });
            for (const item of run.outbox) if (item.kind === "launch_reviewer" && item.milestoneId === ms.id && ["pending", "claimed", "failed", "held"].includes(item.state)) item.state = "cancelled";
            if (!ms.reviews.some((r) => r.status === "done")) {
              ms.status = "returned";
              return tell(`No reviewer answered on "${ms.title}", and the lead chose not to wait. Ask for a review again when it is worth it.`);
            }
            this.advance(run, ms);
          }
          return;
        }
      }
    },

    // The researcher's next step

    labNext(run, out, later) {
      const L = run.lab;
      if (run.status === "paused") return out("paused", `Paused by the lead (${run.pausedReason}). Stop now. Studio wakes this thread when work resumes.`);
      if (run.status === "done") return out("done", "The lead closed this lab. Commit anything left, then stop.");
      const lab = this.labState(run);
      const blocked = this.blocking(run);
      if (blocked)
        return out("waiting_for_lead", `Waiting for the lead: "${blocked.title}". Tell them in chat in one or two lines, then end your turn. If they answer in chat, pass their exact words to studio_relay.`, { wait: true, decisionId: blocked.id, options: blocked.options.map((o) => o.id) });
      const relay = run.outbox.find((i) => i.kind === "launch_reviewer" && ["pending", "failed"].includes(i.state) && this.offerToBuilder(i));
      if (relay)
        return out("start_reviewer", "Studio cannot start the reviewer itself. Call this tool with exactly these arguments, then studio_outbox to confirm it. Do not read or add to the message.", { itemId: relay.id, reviewId: relay.reviewId, tool: relay.tool, args: relay.args });
      const cp = L.checkpoints.at(-1);
      if (cp?.status === "checking") return out("checking", `Studio is running the lab check on ${short(cp.commit)}. You may read and plan, but leave that commit alone. ${later}`, { wait: true });
      const ms = this.activeMilestone(run);
      if (ms?.status === "responding") {
        const open = ms.reviews.flatMap((r) => (r.findings || []).filter((f) => !f.response).map((f) => ({ id: f.id, kind: f.kind, severity: f.severity, title: f.title, detail: f.detail, ...(f.evidence && { evidence: f.evidence }) })));
        return out("respond", `The reviewers finished "${ms.title}". Answer every finding with studio_note kind "response" (findingId, answer, detail): fixed (with the commit), disproved (with what you measured), accepted (a known gap you will not fix now, and why) or for_lead (the lead decides). Verify before you answer: a reviewer can be wrong, and so can you.`, { findings: open, reviews: ms.reviews.filter((r) => r.status === "done").map((r) => ({ ready: r.ready, approach: r.approach, summary: r.summary })) });
      }
      if (ms?.status === "recheck")
        return out("recheck", `Run studio_checkpoint on a commit that contains every fix (${ms.fixCommits.map(short).join(", ")}). "${ms.title}" goes to the lead once a trusted lab check covers them.`, { lab });
      if (cp && ["failed", "blocked"].includes(cp.status))
        return out("fix_check", `Lab check ${cp.id} on ${short(cp.commit)} ${cp.status === "failed" ? "exited with an error" : "could not run or wrote no usable report"}. Fix that, commit and run studio_checkpoint again.`, { output: cp.tail, format: REPORT_FORMAT });
      if (cp?.status === "done" && !cp.trusted)
        return out("fix_checker", `The checker cannot be trusted yet. ${cp.untrustedWhy} Nothing from ${cp.id} counts. Fix the checker or the lineup, not the model, then run studio_checkpoint again.`, { lineup: cp.lineup.filter((x) => !x.sorted) });
      const broken = L.promises.find((p) => p.status === "broken");
      if (broken)
        return out("promise_broken", `The lead's promise ${broken.id} broke at ${broken.brokeAt}: "${broken.text}"${broken.value ? ` (now ${broken.value})` : ""}. Find the change that caused it and fix it. If it cannot hold, ask the lead with studio_ask whether to give it up. Never weaken its test yourself.`, { test: broken.test, lab });
      const lens = L.lenses.find((l) => l.status === "open");
      if (lens)
        return out("translate", `The lead judged by eye: "${lens.observation}". Turn that into a check plus a bad example that lacks it. Add both to the lab, then record them with studio_note kind "lens", id "${lens.id}". If it truly cannot be measured, say so in chat and ask the lead to drop it.`, { picked: lens.picked, lab });
      const proposed = (kind) => this.openDecisions(run).some((d) => d.kind === kind);
      if (!L.focus)
        return out("frame", 'Agree with the lead what this stage is for, then record it with studio_note kind "focus" (now, doneWhen, unlocks). Read earlier attempts and their evidence first if there were any: start from what really happened.', { goal: run.goal, invariants: run.invariants, lab });
      if (!L.criteria.length && !proposed("criteria"))
        return out("frame", 'Propose how every idea will be judged: studio_note kind "criteria", two to eight, each with its question. Ask the lead in chat first; they know what matters.', { examples: this.recipes[run.recipe]?.criteria || [], lab });
      if (!L.references.length)
        return out("references", 'Gather references before inventing rules: real data, papers and pictures of what it should look like. Record each with studio_note kind "reference", with its source and the numbers it gives. Every number the model uses should cite one, or be marked taste or tuned.', { lab });
      if (!L.command && !proposed("checker"))
        return out("checker", 'Propose the lab check with studio_note kind "checker": one command that runs the experiments and writes a report. Studio runs it on a clean copy of the commit you name.', { format: REPORT_FORMAT, lab });
      if (L.command && !L.checkpoints.some((c) => c.trusted))
        return out("checker", "Test the checker before trusting it. Build a lineup: real examples that must pass, and deliberately bad ones that must fail, each for the fault you built in (target). Then commit and run studio_checkpoint. Studio trusts the checker only when it sorts the whole lineup right.", { format: REPORT_FORMAT, lab });
      const named = L.lenses.filter((l) => l.status === "named");
      const reviewing = ms?.status === "reviewing" ? ` Reviewers are reading "${ms.title}": do not brief them.` : "";
      return out(
        "explore",
        `${L.focus ? `Work toward: "${L.focus.now}". Done when: ${L.focus.doneWhen}.` : "Explore."} Run studio_checkpoint after each real change. With studio_note, record what you learn (finding), rules (with what removing them changed) and the lead's decisions (said, with their exact words). Use studio_compare when the lead's eye should decide, and studio_milestone when the focus is met.${named.length ? ` Still to show at a trusted check: ${named.map((l) => `${l.badExample} failing ${l.check}${l.problem ? ` (${l.problem})` : ""}`).join("; ")}.` : ""}${reviewing}`,
        { lab },
      );
    },

    /** What the researcher needs to carry on after losing its memory. */
    labState(run) {
      const L = run.lab;
      const cp = L.checkpoints.findLast((c) => c.status === "done");
      return {
        focus: L.focus && { now: L.focus.now, doneWhen: L.focus.doneWhen, unlocks: L.focus.unlocks },
        criteria: L.criteria.map((c) => `${c.name}: ${c.question}`),
        decided: L.record.filter((r) => r.status === "active").slice(-15).map((r) => `${r.id} ${r.topic}: ${r.decision}`),
        promises: L.promises.filter((p) => p.status !== "retired").map((p) => ({ id: p.id, promise: p.text, test: p.test, status: p.status, ...(p.value && { value: p.value }) })),
        rules: L.rules.filter((r) => r.status !== "cut").map((r) => `${r.id} ${r.name} (${r.status})`),
        candidates: L.candidates.filter((c) => c.status !== "dropped").map((c) => `${c.id} ${c.name} (${c.status})`),
        references: L.references.length,
        lastCheck: cp && {
          id: cp.id,
          commit: short(cp.commit),
          trusted: cp.trusted,
          ...totals(cp),
          worse: (cp.changes || []).filter((c) => c.worse).slice(0, 8).map((c) => `${c.name} ${c.split} ${c.from} to ${c.to}`),
          ...(cp.sourcing?.unsourced && { unsourced: cp.sourcing.missing }),
        },
        heldOut: L.heldOut.length ? `${L.heldOut.length} seeds, hidden` : "none set",
        notebook: `GET /api/runs/${run.id}/notebook`,
      };
    },

    labTick(run) {
      const ms = this.activeMilestone(run);
      if (ms?.status === "reviewing" && !this.openDecisions(run).some((d) => d.kind === "reviewer")) {
        const quiet = ms.reviews.filter((r) => ["launching", "reading"].includes(r.status) && age(r.launchedAt) > REVIEWER_QUIET);
        if (quiet.length) {
          this.decide(run, {
            kind: "reviewer",
            title: "A reviewer has gone quiet",
            detail: `${quiet.length} of ${ms.reviews.length} reviewers on "${ms.title}" have not answered in ${Math.round(REVIEWER_QUIET / MINUTE)} minutes.`,
            milestoneId: ms.id,
            blocking: false,
            options: [
              { id: "relaunch", label: "Start new reviewers", effect: "The quiet ones can no longer answer." },
              { id: "skip", label: "Go on without them", effect: "Uses the reviews that came back." },
            ],
            recommended: "relaunch",
          });
          this.save(run);
        }
      }
      return run.lab.checkpoints.at(-1)?.status === "checking";
    },

    /** A pause stopped reviewers mid-read, so their reviews start again with fresh threads. */
    labResume(run) {
      const ms = this.activeMilestone(run);
      if (ms?.status !== "reviewing") return;
      const models = this.config.reviewers?.length ? this.config.reviewers : [this.config.critic || null];
      const queued = new Set(run.outbox.filter((i) => i.kind === "launch_reviewer" && i.state === "pending").map((i) => i.reviewId));
      for (const [i, r] of ms.reviews.entries()) if (["launching", "reading"].includes(r.status) && !queued.has(r.id)) this.launchReviewer(run, ms, r, models[i] || null);
    },

    labThreads(run) {
      const ms = this.activeMilestone(run);
      return ms ? ms.reviews.filter((r) => ["launching", "reading"].includes(r.status)).map((r) => r.threadId) : [];
    },

    reviewOf(run, item) {
      return run.lab?.milestones.find((m) => m.id === item.milestoneId)?.reviews.find((r) => r.id === item.reviewId);
    },

    /** A Markdown notebook anyone can read, the researcher included. The held-out set is never in it. */
    notebook(run) {
      const L = run.lab;
      const lines = [`# ${run.title}`, "", run.goal, ""];
      const section = (title, items) => items.length && lines.push(`## ${title}`, "", ...items, "");
      if (L.focus) section("Now", [`${L.focus.now}`, "", `Done when: ${L.focus.doneWhen}`, `A yes unlocks: ${L.focus.unlocks}`]);
      section("Criteria", L.criteria.map((c) => `- **${c.name}**: ${c.question}`));
      section("Decisions", L.record.filter((r) => r.status === "active").map((r) => `- **${r.topic}**: ${r.decision}${r.why ? ` (${r.why})` : ""}${r.quote ? ` — "${r.quote}"` : ""} [${r.id}, ${r.by}, ${r.at.slice(0, 10)}]`));
      section("Promises", L.promises.filter((p) => p.status !== "retired").map((p) => `- ${p.id} **${p.text}** — ${p.status}${p.value ? ` (${p.value})` : ""}. Test: ${p.test}`));
      section("Rules", L.rules.map((r) => `- ${r.id} **${r.name}** (${r.status}): ${r.purpose}${r.ablation ? ` Removing it: ${r.ablation}` : ""}${r.reason ? ` Cut because: ${r.reason}` : ""}`));
      section("Candidates", L.candidates.map((c) => `- **${c.name}** (${c.status}): ${c.idea}${c.why ? ` ${c.why}` : ""}`));
      section("References", L.references.map((r) => `- ${r.id} **${r.title}** (${r.type}) — ${r.source}. ${r.supports}${r.numbers.length ? ` Numbers: ${r.numbers.map((n) => `${n.name} = ${n.value}`).join("; ")}` : ""}`));
      section("What we learned", L.findings.slice(-60).reverse().map((f) => `- ${f.at.slice(0, 10)} **${f.title}** ${f.measured} (basis: ${f.basis})`));
      section("By eye", L.lenses.map((l) => `- "${l.observation}" — ${l.status}${l.check ? `: ${l.badExample} must fail ${l.check}` : ""}`));
      section("Lab checks", L.checkpoints.filter((c) => c.status === "done").slice(-10).reverse().map((c) => {
        const t = totals(c);
        return `- ${c.id} ${short(c.commit)} ${c.at.slice(0, 16).replace("T", " ")}: ${c.trusted ? "trusted" : "NOT trusted"}${t.dev ? `, ${t.dev.failed}/${t.dev.runs} development misses` : ""}${t.heldOut ? `, ${t.heldOut.failed}/${t.heldOut.runs} held-out misses` : ""}. ${c.note}`;
      }));
      section("Milestones", L.milestones.map((m) => `- **${m.title}** (${m.status}) on ${short(m.commit)}. ${m.reviews.filter((r) => r.status === "done").map((r) => `${r.family}: ${r.ready}`).join("; ")}`));
      return lines.join("\n");
    },
  };

  for (const name of Object.keys(methods))
    if (name in Studio.prototype) throw new Error(`Lab method ${name} would replace a Studio method`);
  Object.assign(Studio.prototype, methods);
}

