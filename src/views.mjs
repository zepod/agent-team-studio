import { STAGES, modelFamily } from "./studio.mjs";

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

export const summary = (studio, run) => ({
  id: run.id,
  title: run.title,
  status: run.status,
  settled: run.settled,
  legacy: Boolean(run.legacy),
  updatedAt: run.updatedAt,
  headline: headline(studio, run),
  needsYou: run.legacy || run.settled || ["paused", "done"].includes(run.status) ? 0 : studio.openDecisions(run).length,
  proven: run.outcomes.filter((o) => o.status === "proven").length,
  outcomes: run.outcomes.length,
});

/** Everything the dashboard shows. Tokens and thread instructions are left out. */
export function detail(studio, run) {
  if (run.legacy) return { ...run, headline: headline(studio, run) };
  const { outbox, submissions, decisions, ...rest } = run;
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
      .filter((d) => d.status === "open" || d.status === "answered")
      .slice(-30)
      .map(({ before, ...d }) => d),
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

/** What an agent gets from studio_status: compact, and never the whole run. */
export function brief(studio, run) {
  if (run.legacy) return { runId: run.id, title: run.title, record: true, note: "Made by an older Studio. Read only." };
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
