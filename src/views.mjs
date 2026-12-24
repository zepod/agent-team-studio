import { STAGES, modelFamily } from "./studio.mjs";
import { totals } from "./lab.mjs";

const MINUTE = 60_000;
const age = (at) => (at ? Date.now() - Date.parse(at) : Infinity);
const short = (commit) => (commit ? commit.slice(0, 7) : "");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function duration(ms) {
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return plural(minutes, "minute");
  if (minutes < 60 * 36) return plural(Math.round(minutes / 60), "hour");
  return plural(Math.round(minutes / 1440), "day");
}

/** One sentence that answers "how is it going, and does it need me?" */
export function headline(studio, run) {
  const say = (tone, title, detail = "") => ({ tone, title, detail });
  if (run.legacy) return say("quiet", "Record from an older Studio", "Read only. The team marked its own work in this version, so nothing here counts as independent proof.");
  if (run.lab) return labHeadline(studio, run, say);
  const proven = run.outcomes.filter((o) => o.status === "proven").length;
  const count = run.agreedAt ? `${proven} of ${run.outcomes.length} outcomes proven` : "";
  if (run.status === "done") return say("good", "Finished", `You accepted ${short(run.acceptedCommit) || "the result"}. ${count}.`);
  if (run.status === "paused") return say("wait", "Paused", `${run.pausedReason}. ${count}`);
  const open = studio.openDecisions(run).filter((d) => d.blocking);
  if (open.length) return say("you", open[0].kind === "ready" ? "Ready for you" : "Waiting for your decision", run.agreedAt ? count : "Nothing is built until you agree.");
  const stuck = run.outbox.find((i) => i.state === "failed");
  if (stuck) return say("bad", "Studio could not reach T3 Code", stuck.error);
  const builder = studio.builder(run);
  if (studio.silent(run))
    return say("bad", "The builder has gone quiet", `No sign of life for ${duration(age(builder.lastSeenAt))}, even after a reminder.`);
  if (!builder && studio.route() === "none") return say("you", "Start a builder thread", "Studio cannot open T3 threads by itself right now.");
  if (!builder) return say("work", "Starting the builder", "Waiting for its thread to check in.");
  if (run.status === "agreeing") return say("work", "The builder is working out what counts as done", "You will be asked to agree before any building starts.");
  const sub = studio.current(run);
  if (sub?.status === "checking") return say("work", `Running the agreed check on ${short(sub.commit) || "the submission"}`, count);
  if (sub?.status === "review")
    return say("work", sub.openedAt ? "A critic is judging the evidence" : "Waiting for a critic to start", `${count}. Started ${duration(age(sub.reviewStartedAt))} ago.`);
  const since = Math.min(age(sub?.at), age(run.agreedAt));
  const task = run.tasks.find((t) => t.kind === "build" && t.status === "active");
  if (since > 3 * 60 * MINUTE)
    return say("wait", `${duration(since)} without new evidence`, `${task ? `Working on "${task.title}". ` : ""}${count}. This can be normal for long work, but it is worth a look.`);
  return say("work", task ? task.title : "The builder is choosing the next step", count);
}

function labHeadline(studio, run, say) {
  const L = run.lab;
  const cp = L.checkpoints.findLast((c) => c.status === "done");
  const t = cp ? totals(cp) : {};
  const last = cp
    ? `Last check ${short(cp.commit)}: ${cp.trusted ? "trusted" : "not trusted"}${t.dev ? `, ${t.dev.failed} of ${t.dev.runs} runs missed` : ""}${t.heldOut ? `, ${t.heldOut.failed} of ${t.heldOut.runs} held-out runs missed` : ""}.`
    : "No lab check has run yet.";
  if (run.status === "done") return say("good", "Lab closed", L.summary || last);
  if (run.status === "paused") return say("wait", "Paused", run.pausedReason);
  const open = studio.openDecisions(run);
  const first = open.find((d) => d.blocking) || open.find((d) => d.kind === "milestone") || open.find((d) => d.kind === "compare") || open[0];
  if (first) {
    const title = { milestone: "A milestone is ready for you", compare: "Pick by eye: a blind comparison is waiting", criteria: "Agree how ideas are judged", checker: "Agree the lab check", reviewer: "A reviewer has gone quiet" }[first.kind] || "Waiting for your decision";
    return say("you", title, first.title);
  }
  const stuck = run.outbox.find((i) => i.state === "failed");
  if (stuck) return say("bad", "Studio could not reach T3 Code", stuck.error);
  const builder = studio.builder(run);
  if (studio.silent(run)) return say("bad", "The researcher has gone quiet", `No sign of life for ${duration(age(builder.lastSeenAt))}, even after a reminder.`);
  if (!builder && studio.route() === "none") return say("you", "Start a researcher thread", "Studio cannot open T3 threads by itself right now.");
  if (!builder) return say("work", "Starting the researcher", "Waiting for its thread to check in.");
  const running = L.checkpoints.at(-1);
  if (running?.status === "checking") return say("work", `Running the lab check on ${short(running.commit)}`, last);
  const broken = L.promises.find((p) => p.status === "broken");
  if (broken) return say("bad", "A promise broke", `"${broken.text}"${broken.value ? `, now ${broken.value}` : ""}. The researcher must fix it or ask you to give it up.`);
  const ms = studio.activeMilestone(run);
  if (ms) return say("work", { reviewing: "Reviewers are reading the milestone", responding: "The researcher is answering the reviewers", recheck: "Checking the fixes from review" }[ms.status] || "Milestone in review", ms.title);
  if (running && running.status !== "done") return say("bad", "The lab check did not run", "The researcher has been told to fix it.");
  if (cp && !cp.trusted) return say("wait", "The checker is not trusted yet", cp.untrustedWhy);
  if (!L.focus) return say("work", "The researcher is framing the lab", "Talk it through in chat: what is this stage for, and how will you know?");
  return say("work", L.focus.now, last);
}

export const summary = (studio, run) => ({
  id: run.id,
  title: run.title,
  status: run.status,
  settled: run.settled,
  legacy: Boolean(run.legacy),
  mode: run.mode || "work",
  updatedAt: run.updatedAt,
  headline: headline(studio, run),
  needsYou: run.legacy || run.settled || ["paused", "done"].includes(run.status) ? 0 : studio.openDecisions(run).length,
  proven: run.outcomes.filter((o) => o.status === "proven").length,
  outcomes: run.outcomes.length,
});

/** Everything the dashboard shows. Tokens and thread instructions are left out. */
export function detail(studio, run, actor = "human") {
  if (run.legacy) return { ...run, headline: headline(studio, run) };
  const { outbox, submissions, decisions, lab, ...rest } = run;
  const weakReason = (proof) => {
    if (!proof?.weak) return "";
    const review = run.reviews.find((r) => r.id === proof.reviewId);
    if (review.sameFamily) return `The critic is also a ${review.family} model, so it may share the builder's blind spots.`;
    if (review.startedByBuilder) return "Studio did not start this critic itself, so it cannot vouch for who judged.";
    return "The builder's model is unknown, so independence was not confirmed.";
  };
  const member = studio.builder(run);
  const wakeItem = outbox.findLast((i) => i.kind === "wake" && i.threadId === member?.threadId);
  return {
    ...rest,
    headline: headline(studio, run),
    outcomes: run.outcomes.map((o) => ({ ...o, locked: !studio.stageOpen(run, o.stage), weakReason: weakReason(o.proof) })),
    submissions: submissions.filter((s, i) => i >= submissions.length - 12 || run.outcomes.some((o) => o.proof?.submissionId === s.id)).map(({ token, key, ...s }) => s),
    decisions: decisions
      .filter((d) => d.status === "open" || d.status === "answered" || d.kind === "compare")
      .slice(-30)
      .map(({ before, ...d }) => blind(d)),
    ...(lab && { lab: labView(lab, actor) }),
    events: run.events.slice(-150),
    unlockedStages: STAGES.filter((s) => studio.stageOpen(run, s)),
    delivery: {
      route: studio.route(),
      wake: wakeItem?.state || "",
      failed: outbox.filter((i) => i.state === "failed").map((i) => ({ id: i.id, kind: i.kind, error: i.error })),
      error: { webhook: studio.webhookError, none: studio.bridgeBroken }[studio.route()] || "",
    },
    silent: studio.silent(run),
    criticPlan: studio.config.critic
      ? { model: studio.config.critic.model, sameFamily: Boolean(member?.model) && modelFamily(member.model) === modelFamily(studio.config.critic.model) }
      : null,
  };
}

/** A comparison stays blind until the lead picks: no names, scores or the checks' favourite. */
function blind(d) {
  if (d.kind !== "compare" || d.revealed) return d;
  const { checksPrefer, ...rest } = d;
  return { ...rest, variants: d.variants.map(({ letter, artifacts }) => ({ letter, artifacts })) };
}

function labView(lab, actor) {
  const { heldOut, seq, ...rest } = lab;
  return {
    ...rest,
    // The held-out seeds are for the lead's eyes only.
    heldOut: actor === "human" ? heldOut : heldOut.map(() => "hidden"),
    milestones: lab.milestones.map((m) => ({ ...m, reviews: m.reviews.map(({ token, ...r }) => r) })),
  };
}

/** What an agent gets from studio_status: compact, and never the whole run. */
export function brief(studio, run) {
  if (run.legacy) return { runId: run.id, title: run.title, record: true, note: "Made by an older Studio. Read only." };
  if (run.lab)
    return {
      runId: run.id,
      mode: "lab",
      title: run.title,
      goal: run.goal,
      status: run.status,
      now: headline(studio, run).title,
      lab: studio.labState(run),
      invariants: run.invariants,
      waitingForLead: studio.openDecisions(run).map((d) => ({ id: d.id, kind: d.kind, title: d.title })),
      leadSaid: studio.said(run),
      risks: run.risks.filter((r) => r.status !== "resolved").map(({ id, title, plan, status }) => ({ id, title, plan, status })),
      members: run.members.filter((m) => !m.leftAt).map(({ role, threadId, model }) => ({ role, threadId, model })),
    };
  return {
    runId: run.id,
    title: run.title,
    goal: run.goal,
    status: run.status,
    now: headline(studio, run).title,
    outcomes: run.outcomes.map((o) => ({
      id: o.id,
      stage: o.stage,
      title: o.title,
      check: o.check,
      falsifier: o.falsifier,
      status: o.status,
      ...(o.proof && { commit: short(o.proof.commit) }),
      ...(o.finding && { finding: o.finding }),
    })),
    checkCommand: run.checkCommand,
    invariants: run.invariants,
    tasks: run.tasks.filter((t) => t.status !== "done").map(({ id, kind, title, status, doneWhen, dependsOn, outcomeIds }) => ({ id, kind, title, status, doneWhen, dependsOn, outcomeIds })),
    waitingForLead: studio.openDecisions(run).map((d) => ({ id: d.id, title: d.title, options: d.options.map((o) => `${o.id}: ${o.label}`) })),
    leadSaid: studio.said(run),
    risks: run.risks.filter((r) => r.status !== "resolved").map(({ id, title, plan, status }) => ({ id, title, plan, status })),
    members: run.members.filter((m) => !m.leftAt).map(({ role, threadId, model }) => ({ role, threadId, model })),
  };
}
