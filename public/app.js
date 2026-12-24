const $ = (selector, root = document) => root.querySelector(selector);
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const LAST_RUN = "studio.run";
const state = { config: null, runs: [], run: null, id: decodeURIComponent(location.hash.slice(1)) || localStorage.getItem(LAST_RUN), since: {}, showOld: false, allNews: false, drafts: [] };
const drafts = new Map();

const ICONS = {
  proven: '<path d="m5 10.5 3.2 3.2L15 7"/>',
  failed: '<path d="m6 6 8 8m0-8-8 8"/>',
  recheck: '<path d="M15.5 10a5.5 5.5 0 1 1-1.7-4M14 3v3.2h-3.2"/>',
  unproven: '<circle cx="10" cy="10" r="5"/>',
  claimed: '<circle cx="10" cy="10" r="5"/>',
  locked: '<rect x="5.5" y="9" width="9" height="6.5" rx="1.2"/><path d="M7.5 9V7a2.5 2.5 0 0 1 5 0v2"/>',
  more: '<circle cx="4.5" cy="10" r=".9"/><circle cx="10" cy="10" r=".9"/><circle cx="15.5" cy="10" r=".9"/>',
};
const icon = (name, label = "") =>
  `<svg class="icon ${name}" viewBox="0 0 20 20" ${label ? `role="img" aria-label="${esc(label)}"` : 'aria-hidden="true"'}>${ICONS[name]}</svg>`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const commit = (id) => (id ? `<code>${esc(id.slice(0, 7))}</code>` : "");
const isLab = (run) => run?.mode === "lab";
const role = (run) => (isLab(run) ? "researcher" : "builder");
const Role = (run) => (isLab(run) ? "Researcher" : "Builder");
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

function ago(at) {
  const minutes = Math.round((Date.now() - Date.parse(at)) / 60000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 36 * 60) return `${Math.round(minutes / 60)} h ago`;
  return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
const when = (at) => `<time datetime="${esc(at)}" title="${esc(new Date(at).toLocaleString())}">${ago(at)}</time>`;

/** T3 Code opens t3code:// links on this PC. */
function threadLink(link, label) {
  const match = String(link || "").match(/t3-thread:\/\/v2\/([^/]+)\/([^)\s]+)/);
  if (!match) return "";
  const thread = (() => { try { return decodeURIComponent(match[2]); } catch { return match[2]; } })();
  return `<a class="quiet" href="t3code://threads/${encodeURIComponent(match[1])}/${encodeURIComponent(thread)}">${esc(label)}</a>`;
}

async function api(route, body) {
  const res = await fetch(`/api/${route}`, body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (res.status === 401) return location.reload();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Studio answered ${res.status}`);
  return data;
}
const act = async (action, body = {}) => {
  const out = await api(`runs/${encodeURIComponent(state.id)}/${action}`, body);
  await load();
  return out;
};

let toastTimer;
function toast(text, bad = false) {
  const el = $("#toast");
  el.textContent = text;
  el.className = bad ? "bad" : "";
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), bad ? 8000 : 4000);
}

/** Replaces a section only when it changed, keeping typed text, focus and open details. */
function patch(el, html) {
  if (el.last === html) return;
  el.last = html;
  const active = el.contains(document.activeElement) ? document.activeElement : null;
  const key = active?.dataset.key;
  const range = active && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : null;
  const open = new Set([...el.querySelectorAll("details[open]")].map((d) => d.dataset.key));
  el.innerHTML = html;
  for (const d of el.querySelectorAll("details[data-key]")) if (open.has(d.dataset.key)) d.open = true;
  for (const input of el.querySelectorAll("[data-draft]")) input.value = drafts.get(input.dataset.draft) || "";
  if (!key) return;
  const again = el.querySelector(`[data-key="${CSS.escape(key)}"]`);
  again?.focus({ preventScroll: true });
  if (range && again?.setSelectionRange) again.setSelectionRange(...range);
}

const evidenceUrl = (file) => `/api/runs/${encodeURIComponent(state.id)}/evidence/${encodeURIComponent(file)}`;
const isImage = (file) => /\.(png|jpe?g|webp|gif|svg)$/.test(file);

function evidence(artifacts) {
  if (!artifacts?.length) return "";
  const pictures = artifacts.filter((a) => isImage(a.file));
  const files = artifacts.filter((a) => !isImage(a.file));
  return (
    (pictures.length
      ? `<div class="shots">${pictures.map((a) => `<button class="shot" data-do="zoom" data-file="${esc(a.file)}" data-caption="${esc(a.caption || a.name)}" data-key="shot-${esc(a.id)}"><img src="${evidenceUrl(a.file)}" alt="${esc(a.caption || a.name)}"/><span>${esc(a.caption || a.name)}</span></button>`).join("")}</div>`
      : "") +
    (files.length
      ? `<ul class="files">${files.map((a) => `<li><a href="${evidenceUrl(a.file)}" target="_blank" rel="noopener">${esc(a.name)}</a>${a.caption ? ` <span class="muted">${esc(a.caption)}</span>` : ""}</li>`).join("")}</ul>`
      : "")
  );
}

// Drafts: a text worked out in a T3 thread comes back into its field here. Sending stays a click.

const DIALOGS = { goal: ["New goal", "goal"], explore: ["Explore an idea", "text"], fresh: ["Start a different approach", "reason"] };

/** The local draft key of the field a draft fills, matching what the field itself uses. */
function fieldKey(d, name) {
  if (d.field === "tell") return `tell-${d.runId}`;
  if (d.field === "note") return `note-${d.decisionId}`;
  const [title, field] = DIALOGS[d.field];
  return `dialog-${d.runId}-${title}-${name || field}`;
}

const draftButton = (field, decisionId = "") =>
  `<button type="button" class="quiet draft-in-t3" data-do="draft" data-field="${field}" data-id="${esc(decisionId)}" data-key="draft-${field}-${esc(decisionId)}">Draft in T3 Code</button>`;

const draftFor = (field, decisionId = "") =>
  state.drafts.filter((d) => d.field === field && d.runId === (field === "goal" ? "" : state.id) && d.decisionId === decisionId);

/** Once the field's text has been sent, its draft has done its job. */
function finishDraft(field, decisionId = "") {
  for (const d of draftFor(field, decisionId)) api("drafts/close", { draftId: d.id }).catch(() => {});
}

const taken = new Set();
function takeDrafts() {
  for (const d of state.drafts) {
    const mark = `${d.id}@${d.filledAt}`;
    if (d.status !== "filled" || taken.has(mark)) continue;
    taken.add(mark);
    const fill = [[fieldKey(d), d.text], ...(d.field === "goal" && d.title ? [[fieldKey(d, "title"), d.title]] : [])];
    for (const [key, value] of fill) {
      drafts.set(key, value);
      const shown = document.querySelector(`[data-draft="${CSS.escape(key)}"]`);
      if (shown) shown.value = value;
    }
  }
}

function renderDrafts() {
  const mine = state.drafts.filter((d) => !d.runId || d.runId === state.id);
  const close = (d) => `<button class="quiet" data-do="draft-close" data-id="${esc(d.id)}" data-key="draft-close-${esc(d.id)}">Close</button>`;
  patch(
    $("#drafts"),
    mine
      .map((d) => {
        const thread = threadLink(d.link, "Open the thread");
        const form = DIALOGS[d.field] ? `<button class="quiet" data-do="draft-form" data-field="${d.field}" data-key="draft-form-${esc(d.id)}">Open the form</button>` : "";
        const [line, actions] =
          d.error ? [`Studio could not open the T3 thread: ${esc(d.error)}`, `<button class="quiet" data-do="draft-retry" data-id="${esc(d.id)}" data-key="draft-retry-${esc(d.id)}">Try again</button>`]
          : d.status === "opening" ? ["Opening a thread in T3 Code. It asks what you want to say.", ""]
          : d.status === "open" ? ["Being worked out in T3 Code.", thread]
          : [`Ready ${ago(d.filledAt)} and in the field. Read it, then send it from here.`, `${thread}${form}`];
        return `<div class="draft-row ${d.status}"><p><b>${esc(d.label)}.</b> ${line}</p>${d.status === "filled" ? `<p class="prose muted">${esc(clip(d.text, 220))}</p>` : ""}<div class="row">${actions}${close(d)}</div></div>`;
      })
      .join(""),
  );
}

// Sections

function renderTop() {
  const { config, runs, run } = state;
  const waiting = runs.filter((r) => r.needsYou && r.id !== state.id).length;
  const current = runs.filter((r) => !r.settled || r.id === state.id);
  const live = run && !run.legacy;
  const item = (action, label, note = "", cls = "") =>
    `<button data-do="${action}" class="${cls}" data-key="menu-${action}"><span>${label}</span>${note ? `<small>${note}</small>` : ""}</button>`;
  const menu = [
    live && !run.settled && run.status !== "paused" && run.status !== "done" && item("pause", "Pause the team", "Stops the threads. Nothing is lost."),
    live && !run.settled && item("explore", "Explore an idea", "Opens a separate read-only thread."),
    live && !run.settled && !isLab(run) && run.agreedAt && run.status !== "paused" && item("fresh", "Start a different approach", "Old proof stops counting. Commits stay."),
    live && !run.settled && ["running", "agreeing"].includes(run.status) && item("replace", `Replace the ${role(run)}`, "For a thread that is stuck or lost."),
    live && !run.settled && isLab(run) && run.status !== "done" && item("lab-close", "Close the lab", "Ends it. The notebook stays."),
    live && (run.settled ? item("reopen", "Reopen this goal") : item("settle", "Put this goal away", "Hides it from the list.")),
    run && (run.legacy || run.settled || ["paused", "done"].includes(run.status)) && item("delete", "Delete this goal", "Moves it to the archive folder.", "danger"),
    "<hr/>",
    item("sleep", config.sleep.armed ? "Cancel sleep when done" : "Sleep this PC when done", config.sleep.armed ? esc(config.sleep.note) : "Waits until every team is idle."),
    item("remote", "Open on your phone", config.remote.publicUrl ? "Remote access is on." : "Remote access is off."),
  ].filter(Boolean);
  patch(
    $("#top"),
    `<strong><svg viewBox="0 0 26 26" aria-hidden="true"><path d="M2 19 13 3l11 16H2Zm6 4h10M9 15l4-6 4 6"/></svg><span>Agent Team Studio</span></strong>
     <label class="goal-pick"><span class="sr">Goal</span><select data-do="open" data-key="goal-pick">${current.map((r) => `<option value="${esc(r.id)}" ${r.id === state.id ? "selected" : ""}>${esc(r.title)}${r.needsYou ? " (needs you)" : ""}</option>`).join("") || "<option>No goals yet</option>"}</select></label>
     <span class="grow"></span>
     ${waiting ? `<span class="muted elsewhere">${plural(waiting, "other goal")} need${waiting === 1 ? "s" : ""} you</span>` : ""}
     ${config.sleep.armed ? '<span class="muted elsewhere">This PC will sleep when done</span>' : ""}
     <button data-do="new" data-key="new" class="primary">New goal</button>
     <details class="menu" data-key="menu"><summary aria-label="More actions">${icon("more")}</summary><div>${menu.join("")}</div></details>`,
  );
}

function renderGoals() {
  const row = (r) =>
    `<button data-do="open" data-id="${esc(r.id)}" data-key="goal-${esc(r.id)}" class="goal ${r.id === state.id ? "current" : ""}" ${r.id === state.id ? 'aria-current="page"' : ""}><span>${esc(r.title)}</span><small class="${r.needsYou ? "you" : r.headline.tone === "bad" ? "bad" : ""}">${r.legacy ? `Record, ${ago(r.updatedAt)}` : r.needsYou ? "Needs you" : `${esc(r.headline.title)}`}</small></button>`;
  const open = state.runs.filter((r) => !r.settled);
  const old = state.runs.filter((r) => r.settled);
  patch(
    $("#goals"),
    `<h2>Goals</h2>${open.map(row).join("") || '<p class="muted">Nothing is running.</p>'}
     ${old.length ? `<details data-key="old" ${old.some((r) => r.id === state.id) ? "open" : ""}><summary>Put away (${old.length})</summary>${old.map(row).join("")}</details>` : ""}`,
  );
}

function renderStatus() {
  const { run, config } = state;
  if (!run) {
    patch(
      $("#status"),
      `<h1>Give the team a goal</h1>
       <p class="lead">Work: you and the builder agree what counts as done, Studio runs the agreed check on every submission, and a critic from another model judges the evidence. Lab: when the answer is not known yet, you explore with a researcher, and Studio keeps the notebook, runs the lab check, hides a held-out set, shows you variants blind and brings in reviewers at milestones.</p>
       <p><button class="primary" data-do="new" data-key="empty-new">New goal</button></p>
       <p class="muted">Project: ${esc(config.workspace)}. You can also ask an agent in T3 Code to start one.</p>
       ${config.problems?.length ? `<p class="note">Some saved goals could not be opened: ${config.problems.map(esc).join("; ")}</p>` : ""}`,
    );
    return;
  }
  const h = run.headline;
  const failed = run.delivery?.failed || [];
  const noRoute = !run.legacy && run.delivery.route === "none" && !run.members.some((m) => m.role === "builder" && !m.leftAt) && run.status !== "done";
  patch(
    $("#status"),
    `<p class="goal-title">${esc(run.title)}</p>
     <h1 class="tone-${h.tone}">${esc(h.title)}</h1>
     ${h.detail ? `<p class="lead">${esc(h.detail)}</p>` : ""}
     <div class="row">
       ${run.status === "paused" && !run.settled ? '<button class="primary" data-do="resume" data-key="resume">Resume</button>' : ""}
       ${failed.map((f) => `<button class="primary" data-do="retry" data-id="${esc(f.id)}" data-key="retry">Try again</button>`).slice(0, 1).join("")}
       ${run.silent ? `<button class="primary" data-do="replace" data-key="replace-now">Replace the ${role(run)}</button>` : ""}
       ${run.settled && !run.legacy ? '<button data-do="reopen" data-key="reopen">Reopen</button>' : ""}
     </div>
     ${!run.legacy && run.delivery.error ? `<p class="note">${esc(run.delivery.error)}. Threads are not being started or woken until that works again.</p>` : ""}
     ${config.problems?.length ? `<p class="note">Some saved goals could not be opened: ${config.problems.map(esc).join("; ")}</p>` : ""}
     ${noRoute ? `<div class="note"><p>Studio cannot open T3 threads by itself right now. Start one and paste this:</p><p><code>Use Agent Team Studio. You are the ${role(run)} for run ${esc(run.id)}. Call studio_next first.</code></p></div>` : ""}
     ${isLab(run) ? `<details data-key="goal-text"><summary>The goal and the lab check</summary><p class="prose">${esc(run.goal)}</p><p>${run.lab.command ? `Studio runs <code>${esc(run.lab.command)}</code> on a clean copy of each checkpoint.` : "No lab check is agreed yet."}</p><p><a href="/api/runs/${encodeURIComponent(run.id)}/notebook" target="_blank" rel="noopener">Open the notebook</a> <span class="muted">Markdown. The researcher can read it too, without the held-out seeds.</span></p></details>` : `<details data-key="goal-text"><summary>The goal${run.checkCommand ? " and the agreed check" : ""}</summary><p class="prose">${esc(run.goal)}</p>${run.checkCommand ? `<p>Studio runs <code>${esc(run.checkCommand)}</code> on every submitted commit.</p>` : ""}${run.invariants?.length ? `<p>Always true:</p><ul>${run.invariants.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : ""}</details>`}`,
  );
}

const STAGES = { core: "Core", reliability: "Then make it hold up", polish: "Then polish" };

function proposal(decision) {
  const now = new Map(state.run.outcomes.map((o) => [o.id, o]));
  const changing = decision.kind === "brief_change";
  const rows = decision.proposal.outcomes.map((o) => {
    const old = now.get(o.id);
    const mark = !changing ? "" : !old ? "New" : ["title", "check", "falsifier", "stage", "judgedBy"].some((k) => old[k] !== o[k]) ? "Changed" : "Same";
    return `<li><b>${esc(o.title)}</b>${mark ? ` <span class="muted">${mark}</span>` : ""}
      <dl><dt>Shown by</dt><dd>${esc(o.check)}</dd><dt>Not done if</dt><dd>${esc(o.falsifier)}</dd>${o.judgedBy === "check" ? "<dt>Settled by</dt><dd>The agreed check alone, without a critic</dd>" : ""}${mark === "Changed" ? `<dt>Was</dt><dd>${esc(old.title)}. ${esc(old.check)} Not done if: ${esc(old.falsifier)}</dd>` : ""}</dl></li>`;
  });
  const gone = changing ? state.run.outcomes.filter((o) => !decision.proposal.outcomes.some((p) => p.id === o.id)) : [];
  const command = decision.proposal.checkCommand;
  return `<ol class="proposal">${rows.join("")}</ol>
    ${decision.proposal.team === "solo" ? "<p>There is no critic on this goal. You judge each submission yourself.</p>" : ""}
    ${gone.length ? `<p>Would be dropped: ${gone.map((o) => esc(o.title)).join("; ")}</p>` : ""}
    <p>${command ? `On every submission Studio runs <code>${esc(command)}</code> on this PC.` : "No automatic check was proposed. Only the critic and you will judge the work."}${"usualCheck" in decision.proposal ? ` <b>${decision.proposal.usualCheck ? `Your usual check is <code>${esc(decision.proposal.usualCheck)}</code>.` : "This command is new, so read it before you agree."}</b>` : ""}</p>
    ${decision.proposal.repoPath.toLowerCase() === state.config.repoPath.toLowerCase() ? "" : `<p>Works in <code>${esc(decision.proposal.repoPath)}</code>, not your usual project.</p>`}`;
}

function renderDecisions() {
  const { run } = state;
  if (!run || run.legacy || run.settled || run.status === "paused") return patch($("#decisions"), "");
  const open = run.decisions.filter((d) => d.status === "open").sort((a, b) => b.blocking - a.blocking);
  const relayed = run.decisions.filter((d) => d.via === "chat" && d.status === "answered" && Date.now() - Date.parse(d.answeredAt) < 864e5);
  const said = isLab(run) ? run.lab.record.filter((r) => r.by === "relayed" && r.status === "active" && !r.decisionId && Date.now() - Date.parse(r.at) < 3 * 864e5) : [];
  patch(
    $("#decisions"),
    open
      .map((d) => {
        const sub = run.submissions.find((s) => s.id === d.submissionId);
        const shown = d.kind !== "ready" ? [] : [...new Map(run.outcomes.flatMap((o) => run.submissions.find((s) => s.id === o.proof?.submissionId)?.artifacts.filter((a) => o.proof.artifactIds.includes(a.id)) || []).map((a) => [a.id, a])).values()];
        const weak = d.kind === "ready" ? run.outcomes.filter((o) => o.weakReason) : [];
        return `<article class="decision"><h2>${esc(d.title)}</h2>
          ${d.disputed ? '<p class="muted">You took back the relayed answer, so this is open again.</p>' : ""}
          ${d.detail ? `<p class="prose">${esc(d.detail)}</p>` : ""}
          ${d.proposal ? (isLab(run) ? labProposal(d) : proposal(d)) : ""}
          ${d.kind === "compare" ? compareBody(d) : ""}
          ${d.kind === "milestone" ? milestoneBody(d) : ""}
          ${d.kind === "judge" && sub ? `${evidence(sub.artifacts)}<p><b>Known gaps.</b> ${esc(sub.knownGaps)}</p>` : ""}
          ${d.kind === "ready" && sub ? `<p>Accepting covers commit ${commit(sub.commit)}, with the evidence for every outcome below.</p>${evidence(shown)}` : ""}
          ${weak.length ? `<p>${plural(weak.length, "outcome")} rest${weak.length === 1 ? "s" : ""} on weaker proof. ${esc(weak[0].weakReason)}</p>` : ""}
          <div class="options">${d.options
            .map((o) => `<button data-do="answer" data-id="${esc(d.id)}" data-choice="${esc(o.id)}" data-needs="${o.needsText ? 1 : ""}" data-key="${esc(d.id + o.id)}" class="${o.id === d.recommended ? "recommended" : ""}"><span>${esc(o.label)}${o.id === d.recommended ? ' <em>Recommended</em>' : ""}</span><small>${esc(o.effect)}</small></button>`)
            .join("")}</div>
          <label class="note-field">Add a note<textarea rows="2" data-draft="note-${esc(d.id)}" data-key="note-${esc(d.id)}" placeholder="${d.kind === "compare" ? "Needed: what did you see?" : d.options.some((o) => o.needsText) ? "Needed if you want changes" : "Optional"}"></textarea></label>
          ${draftButton("note", d.id)}
          ${d.blocking ? "" : '<p class="muted">The team keeps working while this waits.</p>'}</article>`;
      })
      .join("") +
      relayed
        .map((d) => `<p class="relayed">An agent passed on your answer to "${esc(d.title)}": <b>${esc(d.options.find((o) => o.id === d.choice)?.label)}</b>. It quoted you: “${esc(d.quote)}” <button class="quiet" data-do="dispute" data-id="${esc(d.id)}" data-key="dispute-${esc(d.id)}">I did not say that</button></p>`)
        .join("") +
      said
        .map((r) => `<p class="relayed">The researcher recorded a decision of yours: <b>${esc(r.topic)}: ${esc(r.decision)}</b>${r.promiseId ? ", and made it a promise the lab check tests" : ""}. It quoted you: “${esc(r.quote)}” <button class="quiet" data-do="dispute-record" data-id="${esc(r.id)}" data-key="dispute-${esc(r.id)}">I did not say that</button></p>`)
        .join(""),
  );
}

// Lab mode

function labProposal(d) {
  if (d.kind === "criteria")
    return `<ul class="criteria">${d.proposal.criteria.map((c) => `<li><b>${esc(c.name)}</b> ${esc(c.question)}</li>`).join("")}</ul>`;
  if (d.kind === "checker")
    return d.proposal.command
      ? `<p>Studio would run <code>${esc(d.proposal.command)}</code> on a clean copy of each checkpoint commit.${d.proposal.usual ? ` Your usual lab check is <code>${esc(d.proposal.usual)}</code>.` : ""}</p>`
      : "<p>No command. Studio could then only keep the notebook.</p>";
  return "";
}

function compareBody(d) {
  return `<div class="variants">${d.variants
    .map((v) => `<section><h3>${esc(v.letter)}${v.name ? ` <span class="muted">${esc(v.name)}</span>` : ""}</h3>${evidence(v.artifacts)}</section>`)
    .join("")}</div><p class="muted">Names and scores stay hidden until you pick. Say what you saw: it becomes a check the lab must learn.</p>`;
}

function milestoneBody(d) {
  const ms = state.run.lab.milestones.find((m) => m.id === d.milestoneId);
  if (!ms) return "";
  const cp = state.run.lab.checkpoints.find((c) => c.id === (ms.finalCheckpoint || ms.checkpointId));
  const answers = { fixed: "Fixed", disproved: "Disproved", accepted: "Accepted as a gap", for_lead: "Yours to decide" };
  return `<p>Commit ${commit(ms.commit)}. Claims:</p><ul>${ms.claims.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
    ${ms.reviews
      .filter((r) => r.status === "done")
      .map((r) => `<details class="review" data-key="review-${esc(r.id)}" ${r.findings.some((f) => f.response?.answer === "for_lead") ? "open" : ""}><summary><b>${esc(r.family)}</b>, ${esc(r.lens)} lens: ${{ yes: "ready", with_fixes: "ready once fixed", no: "not ready" }[r.ready]}${r.approach === "doubtful" ? ", doubts the approach" : ""}${r.weak ? " (weaker: not fully independent)" : ""}</summary>
        <p class="prose">${esc(r.summary)}</p>
        <ul class="findings">${r.findings.map((f) => `<li class="sev-${esc(f.severity)}"><b>${esc(f.title)}</b> <span class="muted">${esc(f.kind)}, ${esc(f.severity)}</span><p class="prose">${esc(f.detail)}</p>${f.response ? `<p><b>${answers[f.response.answer]}${f.response.commit ? ` in ${commit(f.response.commit)}` : ""}.</b> ${esc(f.response.detail)}</p>` : ""}</li>`).join("")}</ul>
        ${threadLink(r.link, "Open the reviewer's thread")}</details>`)
      .join("")}
    ${cp ? checkSummary(cp) : ""}`;
}

const totalsOf = (cp) => {
  const sum = (key) => {
    const known = (cp.checks || []).filter((c) => c[key]);
    return known.length ? { failed: known.reduce((n, c) => n + c[key].total - c[key].passed, 0), runs: known.reduce((n, c) => n + c[key].total, 0) } : null;
  };
  return { dev: sum("dev"), heldOut: sum("heldOut") };
};

function checkSummary(cp, full = false) {
  const t = totalsOf(cp);
  const sorted = cp.lineup.filter((x) => x.sorted).length;
  const s = cp.sourcing;
  const worse = (cp.changes || []).filter((c) => c.worse);
  const better = (cp.changes || []).filter((c) => !c.worse);
  return `<div class="check ${cp.trusted ? "trusted" : "untrusted"}">
    <p><b>${cp.trusted ? "Trusted" : "Not trusted"}</b>: the checker sorted ${sorted} of ${cp.lineup.length} lineup examples right. ${cp.trusted ? "" : esc(cp.untrustedWhy)}</p>
    <div class="numbers">${t.dev ? `<span><b>${t.dev.runs - t.dev.failed}/${t.dev.runs}</b> development runs held</span>` : ""}${t.heldOut ? `<span><b>${t.heldOut.runs - t.heldOut.failed}/${t.heldOut.runs}</b> held-out runs held</span>` : ""}${s?.total ? `<span><b>${s.sourced + s.taste + s.tuned}/${s.total}</b> numbers sourced${s.taste || s.tuned ? ` (${s.taste} taste, ${s.tuned} tuned)` : ""}</span>` : ""}</div>
    ${worse.length ? `<p class="worse">Worse since ${esc(cp.since)}: ${worse.map((c) => `${esc(c.name)} ${c.split === "heldOut" ? "held-out " : ""}${c.from} → ${c.to}`).join("; ")}</p>` : ""}
    ${better.length ? `<p class="better">Better since ${esc(cp.since)}: ${better.map((c) => `${esc(c.name)} ${c.split === "heldOut" ? "held-out " : ""}${c.from} → ${c.to}`).join("; ")}</p>` : ""}
    ${s?.unsourced ? `<p class="muted">Not sourced: ${s.missing.map(esc).join(", ")}${s.unsourced > s.missing.length ? "…" : ""}</p>` : ""}
    ${evidence(cp.pictures)}
    ${full ? `<details data-key="lineup-${esc(cp.id)}"><summary>Lineup and checks</summary><table class="lineup"><thead><tr><th>Example</th><th>Should</th><th>Did</th><th>Caught by</th></tr></thead><tbody>${cp.lineup.map((x) => `<tr class="${x.sorted ? "" : "wrong"}"><td>${esc(x.name)}</td><td>${x.expect}</td><td>${x.result}</td><td>${esc(x.failed.join(", "))}${x.target && !x.failed.includes(x.target) ? ` <span class="muted">(should be ${esc(x.target)})</span>` : ""}</td></tr>`).join("")}</tbody></table>
      <table class="lineup"><thead><tr><th>Check</th><th>Development</th><th>Held out</th></tr></thead><tbody>${cp.checks.map((c) => `<tr><td>${esc(c.name)}</td><td>${c.dev ? `${c.dev.passed}/${c.dev.total}` : ""}</td><td>${c.heldOut ? `${c.heldOut.passed}/${c.heldOut.total}` : ""}</td></tr>`).join("")}</tbody></table></details>` : ""}
  </div>`;
}

function renderLab() {
  const { run } = state;
  if (!isLab(run)) return patch($("#lab"), "");
  const L = run.lab;
  const live = !run.settled && run.status !== "done";
  const button = (action, label, extra = "") => (live ? `<button class="quiet" data-do="${action}" data-key="${action}" ${extra}>${label}</button>` : "");
  const last = L.checkpoints.findLast((c) => c.status !== "checking");
  const running = L.checkpoints.at(-1)?.status === "checking" ? L.checkpoints.at(-1) : null;
  const promises = L.promises.filter((p) => p.status !== "retired");
  const marks = { held: "proven", broken: "failed", untested: "unproven" };
  const active = L.record.filter((r) => r.status === "active").reverse();
  const lenses = L.lenses.filter((l) => l.status !== "dropped");
  const rules = L.rules.filter((r) => r.status !== "cut");
  const cut = L.rules.filter((r) => r.status === "cut");
  const list = (items, render, empty) => (items.length ? `<ul class="items">${items.map(render).join("")}</ul>` : `<p class="muted">${empty}</p>`);
  patch(
    $("#lab"),
    `<div class="focus">
       ${L.focus ? `<h2>${esc(L.focus.now)}</h2><dl><dt>Done when</dt><dd>${esc(L.focus.doneWhen)}</dd><dt>Then</dt><dd>${esc(L.focus.unlocks)}</dd></dl>` : '<h2>No focus yet</h2><p class="muted">The researcher will agree with you what this stage is for.</p>'}
       ${L.criteria.length ? `<ul class="criteria">${L.criteria.map((c) => `<li title="${esc(c.question)}"><b>${esc(c.name)}</b> ${esc(c.question)}</li>`).join("")}</ul>` : ""}
     </div>
     <section class="lab-block"><div class="heading"><h2>Lab check</h2><span class="muted">${running ? `Running on ${commit(running.commit)}` : last ? `${esc(last.id)} on ${commit(last.commit)}, ${ago(last.at)}` : L.command ? "Not run yet" : "None agreed yet"}</span></div>
       ${last?.status === "done" ? checkSummary(last, true) : last ? `<p class="worse">${last.status === "failed" ? "The lab check exited with an error" : "Studio could not run or read the lab check"} on ${commit(last.commit)}.</p><pre>${esc(last.tail)}</pre>` : ""}
       ${last ? `<p class="muted">${esc(last.note)}</p>` : ""}
       <p class="muted">Held-out set: ${L.heldOut.length ? `${plural(L.heldOut.length, "seed")}, hidden from the researcher` : "none. Without one, good numbers may only mean the model was tuned to the seeds it sees."} ${button("lab-heldout", L.heldOut.length ? "Change" : "Set one")}</p>
       ${L.checkpoints.length > 1 ? `<details data-key="checks-old"><summary>Earlier checks (${L.checkpoints.length - 1})</summary><ul class="items">${L.checkpoints.slice(0, -1).reverse().map((c) => { const t = totalsOf(c); return `<li>${esc(c.id)} ${commit(c.commit)} ${ago(c.at)}: ${c.status !== "done" ? "did not run" : c.trusted ? "trusted" : "not trusted"}${t.dev ? `, ${t.dev.runs - t.dev.failed}/${t.dev.runs} held` : ""}${t.heldOut ? `, held-out ${t.heldOut.runs - t.heldOut.failed}/${t.heldOut.runs}` : ""}. <span class="muted">${esc(clip(c.note, 140))}</span></li>`; }).join("")}</ul></details>` : ""}
     </section>
     <div class="lab-grid">
       <section class="lab-block"><div class="heading"><h2>Promises</h2>${button("lab-promise", "Add a promise")}</div>
         ${list(promises, (p) => `<li class="promise is-${p.status}">${icon(marks[p.status] || "unproven", p.status)}<span class="grow"><b>${esc(p.text)}</b><small>${{ held: "Holds", broken: `Broke at ${esc(p.brokeAt)}`, untested: "Not tested yet" }[p.status]}${p.value ? `: ${esc(p.value)}` : ""}. Test: ${esc(p.test)}${p.by === "relayed" ? ". Relayed from chat" : ""}</small></span>${live ? `<button class="quiet" data-do="lab-retire" data-id="${esc(p.id)}" data-text="${esc(p.text)}" data-key="retire-${esc(p.id)}">Give up</button>` : ""}</li>`, "Nothing is promised yet. A promise is something that must keep holding while the lab changes everything else.")}
       </section>
       <section class="lab-block"><div class="heading"><h2>Decided</h2>${button("lab-record", "Record a decision")}</div>
         ${list(active.slice(0, 8), (r) => `<li><b>${esc(r.topic)}</b>: ${esc(r.decision)}${r.why ? ` <span class="muted">${esc(r.why)}</span>` : ""}<small>${r.by === "relayed" ? "Relayed from chat" : "You"}, ${ago(r.at)}</small></li>`, "Decisions you make in chat or here are kept, so nobody has to remember them.")}
         ${active.length > 8 ? `<details data-key="decided-more"><summary>${active.length - 8} more</summary><ul class="items">${active.slice(8).map((r) => `<li><b>${esc(r.topic)}</b>: ${esc(r.decision)}</li>`).join("")}</ul></details>` : ""}
       </section>
     </div>
     ${lenses.length ? `<section class="lab-block"><h2>By eye</h2>${list(lenses, (l) => `<li><b>“${esc(l.observation)}”</b><small>${{ open: "The researcher has to turn this into a check", named: `Will be the check ${esc(l.check)}, with ${esc(l.badExample)} as the bad example${l.problem ? `. ${esc(l.problem)}` : ""}`, covered: `Now the check ${esc(l.check)}, since ${esc(l.coveredAt)}` }[l.status]}${l.picked ? `. You picked ${esc(l.picked)}` : ""}</small>${live && l.status !== "covered" ? `<button class="quiet" data-do="lab-lens-drop" data-id="${esc(l.id)}" data-key="lens-drop-${esc(l.id)}">Needs no check</button>` : ""}</li>`, "")}</section>` : ""}
     ${L.milestones.length ? `<section class="lab-block"><h2>Milestones</h2>${list([...L.milestones].reverse(), (m) => `<li><b>${esc(m.title)}</b><small>${{ reviewing: "Reviewers are reading it", responding: "The researcher is answering the reviewers", recheck: "Checking the fixes", with_lead: "Waiting for you above", passed: `Passed ${m.decidedAt ? ago(m.decidedAt) : ""}`, returned: `Sent back${m.leadNote ? `: ${esc(m.leadNote)}` : ""}` }[m.status]}. ${commit(m.commit)}. ${m.reviews.filter((r) => r.status === "done").map((r) => `${esc(r.family)}: ${{ yes: "ready", with_fixes: "ready once fixed", no: "not ready" }[r.ready]}`).join(", ")}</small></li>`, "")}</section>` : ""}
     <details class="lab-block" data-key="notebook-rest"><summary><h2>Notebook</h2> <span class="muted">${plural(L.references.length, "reference")}, ${plural(L.rules.length, "rule")}, ${plural(L.candidates.length, "candidate")}, ${plural(L.findings.length, "finding")}</span></summary>
       <h3>What we learned</h3>${list(L.findings.slice(-10).reverse(), (f) => `<li><b>${esc(f.title)}</b><small>${esc(f.measured)} (from ${esc(f.basis)}), ${ago(f.at)}</small></li>`, "Nothing recorded yet.")}
       <h3>Rules</h3>${list(rules, (r) => `<li><b>${esc(r.name)}</b> <span class="muted">${r.status === "kept" ? "Kept" : "Trying"}</span><small>${esc(r.purpose)}${r.ablation ? ` Without it: ${esc(r.ablation)}` : ""}</small></li>`, "No rules yet.")}
       ${cut.length ? `<p class="muted">Cut: ${cut.map((r) => `${esc(r.name)} (${esc(r.reason)})`).join("; ")}</p>` : ""}
       ${L.candidates.length ? `<h3>Candidates</h3>${list(L.candidates, (c) => `<li><b>${esc(c.name)}</b> <span class="muted">${esc(c.status)}</span><small>${esc(c.idea)}${c.why ? ` ${esc(c.why)}` : ""}</small></li>`, "")}` : ""}
       <h3>References</h3>${list(L.references, (r) => `<li><b>${esc(r.title)}</b> <span class="muted">${esc(r.type)}, ${esc(r.id)}</span><small>${/^https?:\/\//.test(r.source) ? `<a href="${esc(r.source)}" target="_blank" rel="noopener noreferrer">${esc(clip(r.source, 80))}</a>` : esc(r.source)}. ${esc(r.supports)}${r.numbers.length ? ` ${r.numbers.map((n) => `${esc(n.name)} ${esc(n.value)}`).join("; ")}` : ""}</small>${evidence(r.files)}</li>`, "None yet. The researcher gathers them before inventing rules.")}
       <p><a href="/api/runs/${encodeURIComponent(run.id)}/notebook" target="_blank" rel="noopener">The whole notebook as Markdown</a></p>
     </details>`,
  );
}

function renderLabTeam() {
  const { run, config } = state;
  const L = run.lab;
  const researcher = run.members.find((m) => m.role === "builder" && !m.leftAt);
  const stopped = ["paused", "done"].includes(run.status);
  const ms = L.milestones.find((m) => ["reviewing", "responding", "recheck", "with_lead"].includes(m.status));
  const asked = run.decisions.some((d) => d.status === "open");
  const checking = L.checkpoints.at(-1)?.status === "checking";
  const turn = stopped ? "" : run.decisions.some((d) => d.status === "open" && d.blocking) ? "lead" : checking ? "check" : ms?.status === "reviewing" ? "reviewers" : "builder";
  const reading = ms?.reviews.filter((r) => ["launching", "reading"].includes(r.status)) || [];
  const lastReview = L.milestones.flatMap((m) => m.reviews).filter((r) => r.status === "done").at(-1);
  const quiet = researcher?.quietUntil && Date.parse(researcher.quietUntil) > Date.now();
  const node = (id, name, who, now, foot = "") => `<li class="${turn === id ? "turn" : ""}"><b>${name}</b><small>${esc(who)}</small><p>${now}</p><footer>${foot}</footer></li>`;
  const reviewers = config.reviewers?.length ? config.reviewers.join(", ") : config.critic || "Another model";
  patch(
    $("#team"),
    `<div class="heading"><h2>Team</h2><span class="muted">${{ lead: "Your turn", check: "Studio's turn", reviewers: "The reviewers' turn", builder: "The researcher's turn" }[turn] || (run.status === "done" ? "Closed" : "Stopped")}</span></div>
     <ol class="map">
      ${node("builder", "Researcher", researcher?.model || config.builder || "Any model", turn === "builder" ? esc(researcher?.doing || (L.focus ? "Exploring" : "Framing the lab with you")) : "Waiting", researcher ? `<span>${run.silent ? "Quiet since" : "Last seen"} ${ago(researcher.lastSeenAt)}${quiet ? ", long job announced" : ""}</span>${threadLink(researcher.link, "Open thread")}` : "<span>Not connected yet</span>")}
      ${node("check", "Lab check", L.command ? "Run by Studio on a clean copy" : "None agreed", checking ? "Running" : L.checkpoints.length ? `${plural(L.checkpoints.length, "checkpoint")} so far` : "Runs at each checkpoint")}
      ${node("reviewers", "Reviewers", reading.length ? reading.map((r) => r.model || "Any model").join(", ") : lastReview?.model || reviewers, reading.length ? `${plural(reading.length, "reviewer")} reading "${esc(clip(ms.title, 60))}"` : lastReview ? `Last: ${{ yes: "ready", with_fixes: "ready once fixed", no: "not ready" }[lastReview.ready]}` : "Start fresh at each milestone", reading.map((r) => threadLink(r.link, "Open")).join(" "))}
      ${node("lead", "You", "Lead", asked ? "Something is waiting above" : "Talk in chat. Decisions are kept")}
     </ol>`,
  );
}

const NEWS = new Set(["agreed", "check_failed", "judged", "risk", "risk_resolved", "paused", "resumed", "builder_changed", "fresh_start", "explore", "answered", "submitted", "disputed", "accepted",
  "focus", "criteria", "checker", "checkpoint", "promise", "promise_broken", "promise_kept", "picked", "lens_covered", "milestone", "reviewed", "milestone_passed", "milestone_back", "finding", "recorded"]);

function renderDigest() {
  const { run } = state;
  if (!run || run.legacy) return patch($("#digest"), "");
  const since = state.since[run.id];
  const judged = run.events.findLast((e) => ["judged", "check_failed"].includes(e.type))?.at || "";
  const news = run.events.filter((e) => (e.type !== "submitted" || e.at > judged) && NEWS.has(e.type) && (e.by !== "lead" || e.type === "fresh_start") && (!since || e.at > since)).reverse();
  if (!news.length) return patch($("#digest"), "");
  const shown = state.allNews ? news : news.slice(0, 5);
  patch(
    $("#digest"),
    `<h2>${since ? `Since you were here, ${ago(since)}` : "So far"}</h2>
     <ul class="news">${shown.map((e) => `<li>${when(e.at)}<span>${esc(clip(e.text, 260))}${e.by === "relayed" ? " (relayed from chat)" : ""} ${threadLink(e.link, "Open thread")}</span></li>`).join("")}</ul>
     ${news.length > shown.length ? `<button class="quiet" data-do="all-news" data-key="all-news">Show ${news.length - shown.length} more</button>` : ""}`,
  );
}

function outcomeLine(o) {
  if (o.status === "proven")
    return `Confirmed on ${commit(o.proof.commit) || "the submitted files"} by ${{ lead: "you", check: "the agreed check" }[o.proof.by] || esc(o.proof.model)}, ${ago(o.proof.at)}${o.weakReason ? ". Weaker proof" : ""}`;
  if (o.status === "recheck") return `Needs another look. ${esc(o.staleReason)}`;
  if (o.locked && !o.finding) return "Counts only once everything above is proven";
  if (o.status === "claimed") return "Marked done by the team itself";
  if (o.finding) return `${o.status === "failed" ? "Did not hold up" : "Not settled"}. ${esc(clip(o.finding, 220))}`;
  return "Not proven yet";
}

function renderOutcomes() {
  const { run } = state;
  if (!run?.outcomes.length || (!run.legacy && !run.agreedAt)) return patch($("#outcomes"), "");
  const stages = Object.keys(STAGES).filter((s) => run.outcomes.some((o) => o.stage === s));
  const proven = run.outcomes.filter((o) => o.status === "proven").length;
  const words = { proven: "Proven", failed: "Did not hold up", recheck: "Needs another look", unproven: "Not proven", claimed: "Self-reported", locked: "Not started" };
  patch(
    $("#outcomes"),
    `<div class="heading"><h2>What counts as done</h2>${run.legacy ? "" : `<span class="muted">${proven} of ${run.outcomes.length} proven</span>`}</div>
     ${stages
       .map(
         (stage) =>
           `${stages.length > 1 && !run.legacy ? `<h3>${STAGES[stage]}</h3>` : ""}${run.outcomes
             .filter((o) => o.stage === stage)
             .map((o) => {
               const look = o.locked && o.status === "unproven" ? "locked" : o.status;
               const review = run.reviews?.findLast((r) => (run.legacy || r.attempt === run.attempts.length) && r.findings.some((f) => f.outcomeId === o.id));
               const finding = review?.findings.find((f) => f.outcomeId === o.id);
               const sub = run.submissions?.find((s) => s.id === review?.submissionId);
               const files = sub?.artifacts.filter((a) => (finding.artifactIds.length ? finding.artifactIds : sub.claims.find((c) => c.outcomeId === o.id).artifactIds).includes(a.id)) || [];
               const thumb = files.findLast((a) => isImage(a.file));
               return `<details class="outcome is-${look}" data-key="outcome-${esc(o.id)}"><summary>${icon(look, words[look])}<span class="grow"><b>${esc(o.title)}</b><small>${outcomeLine(o)}</small></span>${thumb ? `<img src="${evidenceUrl(thumb.file)}" alt=""/>` : ""}</summary>
                 <div><dl><dt>Shown by</dt><dd>${esc(o.check)}</dd>${o.falsifier ? `<dt>Not done if</dt><dd>${esc(o.falsifier)}</dd>` : ""}
                 ${finding ? `<dt>${{ lead: "You saw", check: "The check showed" }[review.by] || "The critic saw"}</dt><dd>${esc(finding.observation)}</dd>${finding.triedToBreak ? `<dt>Tried to break it</dt><dd>${esc(finding.triedToBreak)}</dd>` : ""}` : o.legacy || (run.legacy && o.finding) ? `<dt>Note</dt><dd>${esc(o.finding)}</dd>` : ""}
                 ${o.weakReason ? `<dt>Weaker proof</dt><dd>${esc(o.weakReason)}</dd>` : ""}
                 ${o.scope?.length ? `<dt>Rechecked when</dt><dd>${o.scope.map((s) => `<code>${esc(s)}</code>`).join(" ")} change${o.scope.length === 1 ? "s" : ""}</dd>` : ""}</dl>
                 ${evidence(files)}${review?.link ? threadLink(review.link, "Open the critic's thread") : ""}</div></details>`;
             })
             .join("")}`,
       )
       .join("")}
     ${lastSubmission()}`,
  );
}

function lastSubmission() {
  const sub = state.run.submissions?.at(-1);
  if (!sub) return "";
  const review = state.run.reviews.find((r) => r.submissionId === sub.id);
  const check = !sub.check ? "The agreed check is running." : { passed: `The agreed check passed in ${Math.max(1, sub.check.seconds)} s.`, failed: "The agreed check failed.", blocked: "Studio could not run the agreed check.", none: "There is no automatic check." }[sub.check.status];
  return `<details class="submission" data-key="submission"><summary>Latest submission ${commit(sub.commit)}, ${ago(sub.at)}${!state.run.legacy && sub.attempt !== state.run.attempts.length ? ", from the earlier approach" : ""}. ${check}</summary>
    <div><p class="prose">${esc(sub.summary)}</p><p><b>Known gaps.</b> ${esc(sub.knownGaps)}</p>${sub.checkTouched?.length ? `<p><b>This change edits tests or files the check runs</b>, so a pass proves less: ${sub.checkTouched.slice(0, 5).map((f) => `<code>${esc(f)}</code>`).join(", ")}</p>` : ""}${review?.biggestProblem ? `<p><b>Biggest problem, per the critic.</b> ${esc(review.biggestProblem)}</p>` : ""}${sub.check?.tail ? `<pre>${esc(sub.check.tail)}</pre>` : ""}${evidence(sub.artifacts)}</div></details>`;
}

function renderTeam() {
  const { run, config } = state;
  if (!run || run.legacy) return patch($("#team"), "");
  if (isLab(run)) return renderLabTeam();
  const builder = run.members.find((m) => m.role === "builder" && !m.leftAt);
  const scouts = run.members.filter((m) => m.role === "scout" && !m.leftAt);
  const sub = run.submissions.at(-1);
  const active = run.tasks.find((t) => t.kind === "build" && t.status === "active");
  const stopped = ["paused", "done"].includes(run.status);
  const asked = !stopped && run.decisions.some((d) => d.status === "open" && d.blocking);
  const turn = stopped ? "" : asked ? "lead" : sub?.status === "checking" ? "check" : sub?.status === "review" ? "critic" : "builder";
  const last = run.reviews.findLast((r) => r.by === "critic" && r.attempt === run.attempts.length);
  const quiet = builder?.quietUntil && Date.parse(builder.quietUntil) > Date.now();
  const node = (id, name, who, now, foot = "") =>
    `<li class="${turn === id ? "turn" : ""}"><b>${name}</b><small>${esc(who)}</small><p>${now}</p><footer>${foot}</footer></li>`;
  patch(
    $("#team"),
    `<div class="heading"><h2>Team</h2><span class="muted">${{ lead: "Your turn", check: "Studio's turn", critic: "The critic's turn", builder: "The builder's turn" }[turn] || (run.status === "done" ? "Finished" : "Stopped")}</span></div>
     <ol class="map ${run.team}">
      ${node("builder", "Builder", builder?.model || config.builder || "Any model", turn === "builder" ? esc(active?.title || builder?.doing || (run.agreedAt ? "Choosing the next step" : "Drafting outcomes")) : "Waiting", builder ? `<span>${run.silent ? "Quiet since" : "Last seen"} ${ago(builder.lastSeenAt)}${quiet ? ", long job announced" : ""}</span>${threadLink(builder.link, "Open thread")}` : "<span>Not connected yet</span>")}
      ${node("check", "Agreed check", run.checkCommand ? "Run by Studio" : "None agreed", run.checkCommand ? (turn === "check" ? "Running" : sub?.check ? { passed: "Last one passed", failed: "Last one failed", blocked: "Could not run", none: "Not used" }[sub.check.status] : "Runs on each submission") : "The critic judges alone")}
      ${run.team === "solo" ? "" : node("critic", "Critic", (turn === "critic" && sub.criticModel) || last?.model || config.critic || "Any model", turn === "critic" ? (sub.openedAt ? "Reading the evidence" : "Starting") : last ? (last.biggestProblem ? `Last found: ${esc(clip(last.biggestProblem, 110))}` : "Last one held up") : "Starts fresh for each submission", `<span>${turn === "critic" ? "" : last ? ago(last.at) : ""}</span>${threadLink(turn === "critic" ? sub.criticLink : last?.link, "Open thread")}`)}
      ${node("lead", "You", run.team === "solo" ? "Judge and lead" : "Lead", asked ? "A decision is waiting above" : "Nothing needed")}
     </ol>
     ${scouts.length ? `<p class="scouts">Looking things up in parallel: ${scouts.map((s) => `${esc(s.doing)} ${s.link ? threadLink(s.link, "Open") : ""}`).join("; ")}</p>` : ""}
     ${run.criticPlan?.sameFamily && run.team !== "solo" ? '<p class="muted">The critic is set to the same model family as the builder. A different one catches more.</p>' : ""}`,
  );
}

function renderWork() {
  const { run } = state;
  if (!run?.tasks.length) return patch($("#work"), "");
  const title = (id) => run.tasks.find((t) => t.id === id)?.title || id;
  const card = (t) => {
    const waits = (t.dependsOn || []).filter((d) => run.tasks.find((x) => x.id === d)?.status !== "done");
    const goals = (t.outcomeIds || []).map((id) => run.outcomes.find((o) => o.id === id)?.title).filter(Boolean);
    return `<details class="task" data-key="task-${esc(t.id)}"><summary>${esc(t.title)}${t.kind === "scout" ? "<small>Read-only lookup</small>" : ""}${waits.length ? `<small>After ${esc(waits.map(title).join(", "))}</small>` : ""}</summary><div>${t.doneWhen ? `<p>Done when: ${esc(t.doneWhen)}</p>` : ""}${goals.length ? `<p>For: ${esc(goals.join("; "))}</p>` : ""}${t.note ? `<p class="prose">${esc(t.note)}</p>` : ""}</div></details>`;
  };
  const lanes = [["active", "Now"], ["next", "Next"], ["done", "Done"], ["parked", "Parked"]].filter(([s]) => s !== "parked" || run.tasks.some((t) => t.status === s));
  patch(
    $("#work"),
    `<div class="heading"><h2>Work</h2>${run.legacy ? "" : '<span class="muted">The builder\'s own list. Only outcomes above count as proof.</span>'}</div>
     <div class="board">${lanes
       .map(([s, label]) => {
         const items = run.tasks.filter((t) => t.status === s);
         if (s === "done") items.reverse();
         return `<section><h3>${label} <span class="muted">${items.length || ""}</span></h3>${items.slice(0, 6).map(card).join("") || '<p class="muted">Nothing</p>'}${items.length > 6 ? `<details data-key="lane-${s}"><summary class="muted">${items.length - 6} more</summary>${items.slice(6).map(card).join("")}</details>` : ""}</section>`;
       })
       .join("")}</div>`,
  );
}

function renderRisks() {
  const { run } = state;
  const open = run?.risks.filter((r) => r.status !== "resolved") || [];
  const done = run?.risks.filter((r) => r.status === "resolved") || [];
  if (!open.length && !done.length) return patch($("#risks"), "");
  patch(
    $("#risks"),
    `<h2>Risks</h2><ul class="risks">${open.map((r) => `<li><b>${esc(r.title)}</b><p>${esc(r.plan)}</p>${run.legacy || run.settled ? "" : `<button class="quiet" data-do="explore" data-text="${esc(`How should we handle this risk? ${r.title}. Current plan: ${r.plan}`)}" data-key="risk-${esc(r.id)}">Work through it in T3</button>`}</li>`).join("") || '<li class="muted">None open</li>'}</ul>
     ${done.length ? `<details data-key="risks-done"><summary class="muted">${done.length} resolved</summary><ul class="risks">${done.map((r) => `<li><b>${esc(r.title)}</b><p>${esc(r.resolution)}</p></li>`).join("")}</ul></details>` : ""}`,
  );
}

function renderTalk() {
  const { run } = state;
  if (!run) return patch($("#talk"), "");
  const live = !run.legacy && !run.settled;
  const items = [
    ...run.reports.filter((p) => !p.replyTo).map((p) => ({ ...p, who: "agent" })),
    ...(run.messages || []).filter((m) => m.kind === "note").map((m) => ({ ...m, who: "you" })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const builder = run.members?.find((m) => m.role === "builder" && !m.leftAt);
  const delivery = (m) =>
    m.status === "done" ? "" : m.status === "seen" ? `Read ${ago(m.seenAt)}, no answer yet` : run.status === "paused" ? "Arrives when you resume" : run.delivery.route === "none" || run.delivery.error ? `Read at the ${role(run)}'s next check-in` : "On its way";
  patch(
    $("#talk"),
    `<div class="heading"><h2>Main thread</h2>${threadLink(builder?.link, "Open in T3")}</div>
     ${live ? `<form data-do="tell"><label><span class="sr">Tell the team</span><textarea rows="3" data-draft="tell-${esc(run.id)}" data-key="tell" placeholder="Tell the team something" required></textarea></label><div class="row"><button class="primary" data-key="send">Send</button><small class="muted">Reaches the ${role(run)} between steps</small><span class="grow"></span>${draftButton("tell")}</div></form>` : ""}
     <ol class="feed">${items
       .slice(0, 60)
       .map((m) =>
         m.who === "you"
           ? `<li class="mine"><small>You, ${ago(m.at)}</small><p class="prose">${esc(m.text)}</p>${m.reply ? `<blockquote><small>${Role(run)}, ${ago(m.doneAt)}</small><p class="prose">${esc(m.reply)}</p></blockquote>` : `<small>${delivery(m)}</small>`}</li>`
           : `<li><small>${run.legacy ? "Team" : Role(run)}, ${ago(m.at)}</small><p class="prose">${esc(m.text)}</p></li>`,
       )
       .join("") || `<li class="muted">Short reports from the ${role(run)} appear here.</li>`}</ol>`,
  );
}

function render() {
  if (!state.config) return;
  renderTop();
  renderGoals();
  renderStatus();
  renderDrafts();
  renderDecisions();
  renderDigest();
  renderLab();
  renderOutcomes();
  renderTeam();
  renderWork();
  renderRisks();
  renderTalk();
  const waiting = state.runs.filter((r) => r.needsYou).length;
  document.title = `${waiting ? `(${waiting}) ` : ""}${state.run?.title || "Agent Team Studio"}`;
}

let ticket = 0;
async function load(id = state.id) {
  const mine = ++ticket;
  const [config, { runs }, { drafts: shared }] = await Promise.all([api("config"), api("runs"), api("drafts")]);
  const target = runs.find((r) => r.id === id) || runs.find((r) => r.needsYou) || runs.find((r) => !r.settled);
  const run = target ? await api(`runs/${encodeURIComponent(target.id)}`) : null;
  if (mine !== ticket) return;
  if (run && !(run.id in state.since)) state.since[run.id] = run.seenAt || null;
  if (run?.id !== state.id) {
    state.allNews = false;
    window.scrollTo(0, 0);
    $("#main").scrollTop = 0;
  }
  Object.assign(state, { config, runs, run, id: run?.id || null, drafts: shared });
  takeDrafts();
  if (run) {
    localStorage.setItem(LAST_RUN, run.id);
    if (location.hash.slice(1) !== encodeURIComponent(run.id)) history.replaceState(null, "", `#${encodeURIComponent(run.id)}`);
  }
  render();
}

// Dialogs

function dialog(title, body, submit, label = "Save") {
  const el = $("#dialog");
  el.className = "";
  el.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2>${body}<p class="error" role="alert" hidden></p><div class="row end"><button type="button" data-do="close">Cancel</button><button class="primary">${esc(label)}</button></div></form>`;
  const form = $("form", el);
  // Closing by accident keeps what was typed.
  const fields = [...form.querySelectorAll('textarea, input[name="title"]')];
  for (const f of fields) {
    f.dataset.draft = `dialog-${title === "New goal" ? "" : state.id}-${title}-${f.name}`;
    f.value = drafts.get(f.dataset.draft) || f.value;
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    const button = $(".primary", form);
    button.disabled = true;
    try {
      await submit(Object.fromEntries(new FormData(form)));
      for (const f of fields) drafts.delete(f.dataset.draft);
      el.close();
    } catch (error) {
      const box = $(".error", form);
      box.textContent = error.message;
      box.hidden = false;
    } finally {
      button.disabled = false;
    }
  };
  el.showModal();
}
const area = (name, label, value = "", extra = "") => `<label>${label}<textarea name="${name}" rows="4" ${extra}>${esc(value)}</textarea></label>`;

const ACTIONS = {
  open: (el) => load(el.dataset.id || el.value),
  close: () => $("#dialog").close(),
  "all-news": () => ((state.allNews = true), renderDigest()),
  new: () =>
    dialog(
      "New goal",
      `<fieldset class="modes"><legend>How to work on it</legend>
         <label class="choice"><input type="radio" name="mode" value="work" checked/><span>Work<small>You know what done looks like. Agree outcomes, one builder makes them true, and a critic checks the proof.</small></span></label>
         <label class="choice"><input type="radio" name="mode" value="lab"/><span>Lab<small>The right answer is not known yet. Explore with a researcher: references, experiments, picks by eye and reviews at milestones.</small></span></label></fieldset>
       <label>What do you want to be true at the end?<textarea name="goal" rows="5" required minlength="15" placeholder="Describe the result, not the steps"></textarea></label>
       ${draftButton("goal")}
       <label>Short name<input name="title" required maxlength="100"/></label>
       <label class="lab-only">Lab check, if you have one<input name="labCommand" placeholder="For example: node lab/run.js"/><small>Studio runs it on a clean copy of each checkpoint. The researcher can propose one later.</small></label>
       <fieldset class="work-only"><legend>Who judges the work</legend>
         <label class="choice"><input type="radio" name="team" value="reviewed" checked/><span>A separate critic<small>${esc(state.config.critic || "Another model")} judges each submission. You decide at the end.</small></span></label>
         <label class="choice"><input type="radio" name="team" value="solo"/><span>I do<small>Cheaper and better for small or visual work. You judge each submission.</small></span></label></fieldset>
       <label>Kind of work<select name="recipe">${[...state.config.recipes].sort((a, b) => (b.id === "general") - (a.id === "general")).map((r) => `<option value="${esc(r.id)}">${esc(r.name)}: ${esc(r.description)}</option>`).join("")}</select></label>
       <label>Project folder<input name="repoPath" value="${esc(state.config.repoPath)}" required/></label>`,
      async (data) => {
        if (data.mode === "lab") delete data.team;
        else delete data.labCommand;
        const { runId } = await api("runs", data);
        finishDraft("goal");
        await load(runId);
      },
      "Start",
    ),
  answer: async (el) => {
    const field = $(`[data-draft="note-${CSS.escape(el.dataset.id)}"]`);
    const note = field.value.trim();
    if (el.dataset.needs && !note) {
      field.focus();
      return toast("Say what should change first.", true);
    }
    const buttons = [...el.parentElement.children];
    buttons.forEach((b) => (b.disabled = true));
    try {
      const { applied } = await act("answer", { decisionId: el.dataset.id, choice: el.dataset.choice, note });
      drafts.delete(field.dataset.draft);
      finishDraft("note", el.dataset.id);
      toast(applied);
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  },
  dispute: (el) => act("dispute", { decisionId: el.dataset.id }).then(() => toast("Undone. The team was told to stop acting on it.")),
  resume: () => dialog("Resume the team", area("note", "Anything they should know first?", "", 'placeholder="Optional"'), (d) => act("resume", d), "Resume"),
  pause: () => dialog("Pause the team", area("reason", "Why? The team will see this.", "", 'placeholder="Optional"'), (d) => act("pause", d), "Pause"),
  retry: (el) => act("retry", { itemId: el.dataset.id }).then(() => toast("Trying again.")),
  explore: (el) =>
    dialog("Explore an idea", `<p class="muted">Opens a read-only thread in T3 Code. The builder keeps working.</p>${area("text", "What do you want to explore?", el.dataset.text, "required")}${draftButton("explore")}`, (d) => act("explore", d).then(() => finishDraft("explore")).then(() => toast("The thread will appear in T3 Code and under recent news.")), "Open thread"),
  fresh: () => dialog("Start a different approach", `<p>Every outcome must be proven again and open tasks are parked. Earlier commits stay in Git.</p>${area("reason", "What was wrong with this approach?", "", 'required minlength="5"')}${draftButton("fresh")}`, (d) => act("fresh-start", d).then(() => finishDraft("fresh")), "Start fresh"),
  replace: () => dialog(`Replace the ${role(state.run)}`, `<p>Stops the current ${role(state.run)} thread and opens a new one. It picks up from ${isLab(state.run) ? "the notebook" : "the outcomes, tasks"} and commits recorded here.</p>`, () => act("replace-builder"), "Replace"),
  "dispute-record": (el) => act("dispute", { recordId: el.dataset.id }).then(() => toast("Taken back. The researcher was told to ask you.")),
  "lab-close": () => dialog("Close the lab", `<p>The researcher is told to stop. The notebook, checks and evidence stay.</p>${area("summary", "What did the lab settle?", "", 'placeholder="Optional. Goes into the notebook."')}`, (d) => act("lab-close", d), "Close the lab"),
  "lab-record": () => dialog("Record a decision", `<label>About<input name="topic" required minlength="3" maxlength="120" placeholder="For example: River rules"/></label>${area("decision", "What you decided", "", 'required minlength="3"')}${area("why", "Why", "", 'placeholder="Optional"')}`, (d) => act("lab-record", d).then(() => toast("Recorded. The researcher was told.")), "Record"),
  "lab-promise": () => dialog("Add a promise", `<p class="muted">Something that must stay true from now on. Every trusted lab check tests it, and Studio tells you if it breaks.</p>${area("text", "What must stay true", "", 'required minlength="3"')}${area("test", "How the lab check tests it", "", 'required minlength="10" placeholder="For example: no river cell is higher than the one before it, on every seed"')}`, (d) => act("lab-promise", d).then(() => toast("The researcher will add it to the lab check.")), "Add"),
  "lab-retire": (el) => dialog("Give up this promise", `<p>${esc(el.dataset.text)}</p>${area("reason", "Why it no longer has to hold", "", 'required minlength="4"')}`, (d) => act("lab-retire", { ...d, promiseId: el.dataset.id }), "Give it up"),
  "lab-heldout": () => dialog("Held-out seeds", `<p class="muted">Seeds the researcher never sees. The lab check gets them, and only totals come back, so you can tell real progress from tuning.</p><label>Make new random seeds<input name="generate" type="number" min="1" max="100" placeholder="How many, for example 10"/></label>${area("seeds", "Or paste your own, separated by commas", (state.run.lab.heldOut || []).join(", "))}`, (d) => act("lab-heldout", d.generate ? { generate: Number(d.generate) } : { seeds: d.seeds }), "Save"),
  "lab-lens-drop": (el) => act("lab-lens-drop", { lensId: el.dataset.id, reason: "You said it needs no check" }),
  settle: () => act("settle", { settled: true }).then(() => toast("Put away.")),
  reopen: () => act("settle", { settled: false }),
  delete: () => dialog("Delete this goal", `<p>Moves “${esc(state.run.title)}” and its evidence to the <code>runs/archive</code> folder.</p>`, () => act("delete"), "Delete"),
  sleep: async () => {
    const { armed } = await api("sleep", { armed: !state.config.sleep.armed });
    await load();
    toast(armed ? "This PC will sleep once every team has been idle for about six minutes." : "The PC stays awake.");
  },
  remote: async () => {
    const { local } = state.config;
    const remote = local ? await api("remote", { show: true }) : state.config.remote;
    const link = remote.magicUrl || remote.publicUrl;
    const el = $("#dialog");
    el.className = "";
    el.innerHTML = `<div class="sheet"><h2>Open on your phone</h2>${
      link
        ? `<p>Open this address on the other device.${remote.magicUrl ? " It signs in by itself, so share it with nobody." : ""}</p><p><input readonly value="${esc(link)}" aria-label="Address" type="${remote.magicUrl ? "password" : "text"}"/></p><div class="row"><button class="primary" data-do="copy" data-text="${esc(link)}">Copy address</button>${remote.permanent || !local ? "" : '<button data-do="remote-off">Turn off</button>'}</div>`
        : local ? '<p>Creates a temporary public address, protected by your access token.</p><div class="row"><button class="primary" data-do="remote-on">Turn on</button></div>' : "<p>Turn this on from the PC that runs Studio.</p>"
    }<div class="row end"><button data-do="close">Close</button></div></div>`;
    el.showModal();
  },
  "remote-on": async (el) => {
    el.disabled = true;
    el.textContent = "Connecting…";
    try {
      await api("remote", { enabled: true });
    } finally {
      $("#dialog").close();
    }
    await load();
    ACTIONS.remote();
  },
  "remote-off": async () => {
    await api("remote", { enabled: false });
    $("#dialog").close();
    await load();
  },
  draft: async (el) => {
    const { field } = el.dataset;
    const decisionId = el.dataset.id || "";
    const form = el.closest("form");
    const box = field === "tell" || field === "note" ? $(`[data-draft="${CSS.escape(field === "tell" ? `tell-${state.id}` : `note-${decisionId}`)}"]`) : $(`[name="${DIALOGS[field][1]}"]`, form);
    el.disabled = true;
    try {
      await api("drafts", { field, runId: field === "goal" ? "" : state.id, decisionId, seed: box?.value.trim() || "" });
      // What was typed stays in the field. The form can be opened again from the draft.
      if (DIALOGS[field]) $("#dialog").close();
      toast("A T3 Code thread is opening. When you finish there, the text comes back into this field.");
      await load();
    } finally {
      el.disabled = false;
    }
  },
  "draft-close": (el) => api("drafts/close", { draftId: el.dataset.id }).then(() => load()),
  "draft-retry": (el) => api("drafts/retry", { draftId: el.dataset.id }).then(() => load()),
  "draft-form": (el) => ({ goal: () => ACTIONS.new(), explore: () => ACTIONS.explore({ dataset: {} }), fresh: () => ACTIONS.fresh() })[el.dataset.field](),
  copy: (el) => navigator.clipboard.writeText(el.dataset.text).then(() => toast("Copied.")),
  zoom: (el) => {
    const box = $("#dialog");
    box.className = "zoom";
    box.innerHTML = `<figure><img src="${evidenceUrl(el.dataset.file)}" alt="${esc(el.dataset.caption)}"/><figcaption>${esc(el.dataset.caption)}</figcaption></figure><button data-do="close">Close</button>`;
    box.showModal();
  },
};

const run = (el, event) =>
  Promise.resolve()
    .then(() => ACTIONS[el.dataset.do](el, event))
    .catch((error) => toast(error.message, true));

document.addEventListener("click", (event) => {
  const el = event.target.closest("button[data-do]");
  const menu = $(".menu[open]");
  if (menu && (!menu.contains(event.target) || el)) menu.open = false;
  if (el) run(el, event);
  else if (event.target.id === "dialog" && !$("form", event.target)) event.target.close();
});
document.addEventListener("change", (event) => event.target.matches("select[data-do]") && run(event.target, event));
document.addEventListener("input", (event) => event.target.dataset.draft && drafts.set(event.target.dataset.draft, event.target.value));
let sending = false;
document.addEventListener("submit", async (event) => {
  if (event.target.dataset.do !== "tell") return;
  event.preventDefault();
  const field = $("textarea", event.target);
  const text = field.value.trim();
  if (!text || sending) return;
  sending = true;
  const key = field.dataset.draft;
  try {
    await act("tell", { text });
    finishDraft("tell");
    // Keep anything typed while it was on its way.
    if ((drafts.get(key) ?? "").trim() === text) {
      drafts.delete(key);
      const now = $(`[data-draft="${CSS.escape(key)}"]`);
      if (now) now.value = "";
    }
  } catch (error) {
    toast(error.message, true);
  } finally {
    sending = false;
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    const menu = $(".menu[open]");
    if (menu) {
      menu.open = false;
      $("summary", menu).focus();
    }
  }
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && event.target.dataset?.key === "tell") event.target.form.requestSubmit();
});

// "Since you were here" moves on only after the page has really been looked at.
let visibleFor = 0;
let hiddenAt = 0;
setInterval(() => {
  if (document.visibilityState !== "visible" || !state.run || state.run.legacy) return;
  visibleFor += 5;
  if (visibleFor % 15 === 0) api(`runs/${encodeURIComponent(state.id)}/seen`, { at: state.run.updatedAt }).catch(() => {});
}, 5000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") return (hiddenAt = Date.now());
  visibleFor = 0;
  if (Date.now() - hiddenAt > 10 * 60000) state.since = {};
  load().catch(() => {});
});
setInterval(render, 30000);
addEventListener("hashchange", () => load(decodeURIComponent(location.hash.slice(1))).catch((e) => toast(e.message, true)));

try {
  await load();
  const events = new EventSource("/api/events");
  let timer;
  const refresh = () => {
    clearTimeout(timer);
    timer = setTimeout(() => load().catch((e) => toast(e.message, true)), 200);
  };
  let dropped = false;
  events.addEventListener("run", refresh);
  events.addEventListener("sleep", refresh);
  events.addEventListener("remote", refresh);
  events.onopen = () => {
    if (dropped) refresh();
    dropped = false;
  };
  events.onerror = () => {
    if (!dropped) toast("Lost contact with Studio. Reconnecting.", true);
    dropped = true;
  };
} catch (error) {
  $("#status").innerHTML = `<h1>Studio did not load</h1><p>${esc(error.message)}</p>`;
}
