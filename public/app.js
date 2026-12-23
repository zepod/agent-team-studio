const $ = (s) => document.querySelector(s),
  esc = (x) =>
    String(x ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
let cfg,
  r,
  list,
  spec,
  tpl,
  guard,
  stageProgress,
  criteriaSync,
  teamAlignment,
  userAction = null,
  sleepState = { armed: false, status: "idle", busyReason: null },
  remoteState = { enabled: false, status: "stopped", publicUrl: null, magicUrl: null },
  selection = "thread",
  navLayer = "detail",
  seq = 0,
  actions = [],
  timer;
const lanes = {
  active: "Active",
  next: "Up next",
  deferred: "Deferred",
  done: "Done",
};
const steps = {
  director: ["gate_design", "gate_review"],
  thinking: ["design"],
  consolidator: ["contract", "architect", "evaluator"],
  worker: ["loops", "delivery"],
  harness: ["det_gate"],
  auditor: [],
};
const time = (s) =>
  new Date(s).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
const btn = (html, fn, cls = "", attrs = "") =>
  `<button type="button" class="${cls}" data-a="${actions.push(fn) - 1}" ${attrs}>${html}</button>`;
const pick = (label, key, cls = "", attrs = "") =>
  btn(
    label,
    () => select(key),
    cls + (key === selection ? " current" : ""),
    attrs,
  );
const options = (items, selected) =>
  items
    .map(
      ([v, l]) =>
        `<option value="${esc(v)}" ${v === selected ? "selected" : ""}>${esc(l)}</option>`,
    )
    .join("");
const heading = (name, action = "") =>
  `<div class="heading"><h2>${esc(name)}</h2>${action}</div>`;
const stamp = (s) =>
  `<small class="dot ${esc(s)}">${esc(s?.replaceAll("_", " "))}</small>`;
const choices = (items, selected, fn) =>
  `<div class="row">${Object.entries(items)
    .map(([v, l]) => btn(esc(l), () => fn(v), v === selected ? "current" : ""))
    .join("")}</div>`;
function notice(msg) {
  let el = $("[role=alert]");
  el.hidden = false;
  el.textContent = msg;
  clearTimeout(timer);
  timer = setTimeout(() => (el.hidden = true), 5500);
}
async function api(path, body, method) {
  const res = await fetch(
    "/api/" + path,
    method
      ? { method }
      : body
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {},
  );
  const data = await res.json();
  if (!res.ok) throw Error(data.error || res.status);
  return data;
}
async function settleGoal(item, settled = true) {
  await api("runs/" + encodeURIComponent(item.id) + "/settle", { settled });
  notice(
    settled
      ? `Settled "${item.title}" — hidden from active goals, available under Settled.`
      : `Reopened "${item.title}".`,
  );
  if (settled && r?.id === item.id) {
    selection = "thread";
    const nextActive = list.find((x) => !x.settled && x.id !== item.id);
    if (nextActive) return load(nextActive.id);
    navLayer = "goals";
  }
  await load(settled ? r?.id : item.id);
}
async function load(id = r?.id) {
  const n = ++seq;
  const { runs } = await api("runs");
  if (n !== seq) return;
  if (!runs.length) {
    const demo = await api("runs/demo", {});
    return load(demo.run.id);
  }
  const activeRuns = runs.filter((x) => !x.settled);
  if (!runs.some((x) => x.id === id)) id = (activeRuns[0] || runs[0]).id;
  const data = await api("runs/" + id);
  if (n !== seq) return;
  list = runs;
  r = data.run;
  guard = data.stopGuard;
  stageProgress = data.stageProgress || null;
  criteriaSync = data.criteriaSync || null;
  teamAlignment = data.teamAlignment || null;
  userAction = data.userAction || null;
  localStorage.setItem("studio.run", id);
  tpl = cfg.templates[r.templateId] || cfg.templates[cfg.defaultTemplate];
  spec =
    cfg.teamSpecsByTemplate[tpl.id][r.profile] ||
    cfg.teamSpecsByTemplate[tpl.id].lean;
  render();
}
async function post(path, body = {}) {
  const id = r.id;
  const result = await api("runs/" + id + "/" + path, body);
  if (result.error) notice(result.error);
  if (path === "pause" && r.mode === "live")
    notice(
      result.liveDispatched
        ? "Interruption requested. Confirm external threads have stopped."
        : "Workflow paused. External threads may still run.",
    );
  if (id === r.id) await load(id);
}
function select(key) {
  selection = key;
  render();
  $("#inspector").scrollTop = 0;
  if (innerWidth <= 850) $("#inspector").scrollIntoView();
}
async function toggleSleepWhenDone() {
  const next = !sleepState?.armed;
  const res = await api("sleep-when-done", { armed: next });
  sleepState = res.sleepWhenDone || { armed: next };
  notice(
    sleepState.armed
      ? "Sleep when done armed — this PC will sleep once all team work finishes."
      : "Sleep when done cancelled.",
  );
  render();
}
function openRemoteModal() {
  const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);
  const d = $("dialog"),
    form = $("form");
  const draw = () => {
    const running = remoteState?.status === "running" && remoteState?.publicUrl;
    form.innerHTML =
      heading("Phone & Remote Access") +
      `<p class="small">Exposes Agent Team Studio over HTTPS via Cloudflare Tunnel, gated by your local access token (stored in <code>.env.local</code>).</p>` +
      (running
        ? `<label>Public URL<input readonly value="${esc(remoteState.publicUrl)}"></label>` +
          (remoteState.magicUrl
            ? `<label>One-tap phone login link<input readonly value="${esc(remoteState.magicUrl)}"></label>`
            : "") +
          `<div class="row" style="margin-top:12px">${
            remoteState.magicUrl
              ? `<button type="button" class="primary" id="copy-magic">Copy phone login link</button>`
              : ""
          }${isLocal ? `<button type="button" id="stop-tunnel">Stop tunnel</button>` : ""}<button type="button" id="cancel">Close</button></div>`
        : `<p class="small">${remoteState?.error ? `<span class="failed">${esc(remoteState.error)}</span>` : "Tunnel is currently stopped."}</p>` +
          `<div class="row" style="margin-top:12px">${
            isLocal
              ? `<button type="button" class="primary" id="start-tunnel">Start public HTTPS URL</button>`
              : ""
          }<button type="button" id="cancel">Close</button></div>`);
    $("#cancel").onclick = () => d.close();
    const copyBtn = $("#copy-magic");
    if (copyBtn) {
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(remoteState.magicUrl);
          notice("Copied one-tap phone login link.");
        } catch {
          notice("Select and copy the link from the box above.");
        }
      };
    }
    const startBtn = $("#start-tunnel");
    if (startBtn) {
      startBtn.onclick = async () => {
        startBtn.disabled = true;
        startBtn.textContent = "Starting Cloudflare Tunnel…";
        try {
          const res = await api("remote", { enabled: true });
          remoteState = res.remote || remoteState;
          render();
          draw();
        } catch (err) {
          remoteState = { ...remoteState, error: err.message };
          draw();
        }
      };
    }
    const stopBtn = $("#stop-tunnel");
    if (stopBtn) {
      stopBtn.onclick = async () => {
        stopBtn.disabled = true;
        const res = await api("remote", { enabled: false });
        remoteState = res.remote || { enabled: false, status: "stopped" };
        render();
        draw();
      };
    }
  };
  draw();
  d.showModal();
}
function render() {
  actions = [];
  const waiting = r.status === "waiting_human" && !r.paused;
  const needsUser = Boolean(userAction?.required);
  document.title = needsUser
    ? `⚠ Action needed · ${r.title} · Agent Team Studio`
    : `${r.title} · Agent Team Studio`;
  const risks = r.risks.filter((x) => x.status !== "resolved");
  const activeGoals = list.filter((x) => !x.settled);
  const settledGoals = list.filter((x) => x.settled);
  const dropdownRuns = r.settled
    ? [...activeGoals, list.find((x) => x.id === r.id)].filter(Boolean)
    : activeGoals.length
      ? activeGoals
      : list;
  const hasAuditorRole = Boolean(spec?.auditor);
  $("#bar").innerHTML = `<select aria-label="Workspace run" id="runs">${options(
    dropdownRuns.map((x) => [x.id, x.settled ? `${x.title} (settled)` : x.title]),
    r.id,
  )}</select>
 ${stamp(r.options.observer ? "connected board" : r.mode === "live" ? "live" : r.options.isDemo ? "demo" : "preview")}<span class="grow"></span>
 ${pick("Search  ·  Ctrl K", "search")}${pick("Health · " + esc(r.healthStatus), hasAuditorRole ? "auditor" : "consolidator", esc(r.healthStatus))}
 ${btn("Team brief", openBriefModal)}
 ${r.status === "completed" ? stamp("completed") : btn(r.paused ? "Resume" : "Pause", () => post(r.paused ? "resume" : "pause"))}
 ${needsUser ? (userAction.ctaTarget === "resume" ? btn("⚠ " + esc(userAction.ctaLabel), () => post("resume"), "primary") : userAction.ctaTarget === "pivot" ? btn("⚠ " + esc(userAction.ctaLabel), openPivotModal, "primary") : pick("⚠ " + esc(userAction.ctaLabel), userAction.ctaTarget, "primary")) : ""}
 ${btn(
   sleepState?.armed ? "☾ Sleep armed" : "☾ Sleep when done",
   toggleSleepWhenDone,
   sleepState?.armed ? "warn" : "",
   `title="${esc(sleepState?.armed ? sleepState.busyReason || "Will sleep this PC once all team work finishes (click to cancel)" : "Put this local PC to sleep once all active team work finishes")}"`,
 )}
 ${btn(
   remoteState?.status === "running" ? "🌐 Live URL" : "🌐 Remote",
   openRemoteModal,
   remoteState?.status === "running" ? "mint" : "",
   `title="${esc(remoteState?.publicUrl || "Expose HTTPS URL for your phone")}"`,
 )}
 ${btn("+ Explore idea", think)}
 ${btn("+ New run", newRun, "primary")}`;
  $("#runs").onchange = (e) => {
    selection = "thread";
    navLayer = "detail";
    load(e.target.value).catch(report);
  };
  $("#goals").innerHTML =
    navLayer === "goals"
      ? `<div class="nav-layer-goals">${heading(
          "Goals",
          btn("+ New", newRun, "flat", 'aria-label="New goal"'),
        )}${
          activeGoals
            .map(
              (x) =>
                `<div class="row" style="gap:4px;align-items:stretch">${btn(
                  `<span class="goal-item"><span>${esc(x.title)}</span><span class="goal-item-meta">${x.traceabilityCount ? esc(x.traceabilityCount) : ""} ›</span></span>`,
                  () => {
                    selection = "thread";
                    navLayer = "detail";
                    return load(x.id);
                  },
                  "block flat grow" + (x.id === r.id ? " current" : ""),
                )}${btn("✓", () => settleGoal(x, true), "flat", `aria-label="Settle ${esc(x.title)}" title="Settle goal (hide from sidebar, keep for analysis)"`)}</div>`,
            )
            .join("") || '<p class="small">No active goals.</p>'
        }${
          settledGoals.length
            ? `<hr><details><summary>Settled goals (${settledGoals.length})</summary>${settledGoals
                .map(
                  (x) =>
                    `<div class="row" style="gap:4px;align-items:stretch;margin-top:6px">${btn(
                      `<span class="goal-item"><span>${esc(x.title)}</span><span class="goal-item-meta">›</span></span>`,
                      () => {
                        selection = "thread";
                        navLayer = "detail";
                        return load(x.id);
                      },
                      "block flat grow" + (x.id === r.id ? " current" : ""),
                    )}${btn("↺", () => settleGoal(x, false), "flat", `aria-label="Reopen ${esc(x.title)}" title="Reopen goal"`)}</div>`,
                )
                .join("")}</details>`
            : ""
        }</div>`
      : `<div class="nav-layer-detail"><div class="heading" style="margin-bottom:10px">${btn(
          "← All goals",
          () => {
            navLayer = "goals";
            render();
          },
          "flat nav-back",
        )}${
          r.settled
            ? btn("↺ Reopen", () => settleGoal(r, false), "flat", 'title="Reopen settled goal"')
            : btn("✓ Settle", () => settleGoal(r, true), "flat", 'title="Settle goal (hide from sidebar, keep for analysis)"')
        }</div>
 ${pick(
   `<b>${esc(r.title)}</b>${r.settled ? ' <small>(settled)</small>' : ""}<small style="display:block;margin-top:4px">${r.traceability.filter((t) => t.status === "proven").length} / ${r.traceability.length} proven${criteriaSync ? ` · v${esc(criteriaSync.version)}${criteriaSync.inSync ? "" : " ⚠"}` : ""} · Details ›</small>`,
   "goal",
   "block",
   'style="background:#1b2929"',
 )}
 <hr>
 ${heading("Goal criteria", btn("+", () => criterion("goal"), "flat", 'aria-label="Add goal criterion"'))}
 ${
   r.traceability
     .map((t, i) => [t, i])
     .filter(([t]) => t.tier === "goal")
     .map(([t, i]) =>
       pick(
         stamp(t.status) + "<br>" + esc(t.title),
         "criterion:" + i,
         "block flat",
       ),
     )
     .join("") ||
   '<p class="small warn">No high-level goal criteria yet.</p>'
 }
 <hr>
 ${heading("Milestone checks", btn("+", () => criterion("milestone"), "flat", 'aria-label="Add milestone check"'))}
 ${
   r.traceability
     .map((t, i) => [t, i])
     .filter(([t]) => t.tier !== "goal")
     .map(([t, i]) =>
       pick(
         stamp(t.status) + "<br>" + esc(t.title),
         "criterion:" + i,
         "block flat",
       ),
     )
     .join("") || '<p class="small">No milestone checks linked yet.</p>'
 }
 <hr>
 ${pick("Stop conditions", "guard", "block flat")}
 ${pick("Checkpoints", "checkpoints", "block flat")}</div>`;
  const criteriaIssues = (teamAlignment?.issues || []).filter((i) =>
    [
      "criteria_director_desync",
      "criteria_source_doc_drift",
      "missing_goal_criteria",
      "premature_interface_work",
      "wip_limit_exceeded",
      "unexpected_polling_schedule",
    ].includes(i.code),
  );
  const userActionHero = needsUser
    ? `<section class="user-action-hero" role="status" aria-live="assertive"><div class="user-action-top"><span class="user-action-eyebrow"><span class="beacon-dot" aria-hidden="true"></span>Waiting for you</span><small>${esc(r.title)}</small></div><h2>${esc(userAction.headline)}</h2><p>${esc(userAction.detail)}</p><div class="row">${
        userAction.ctaTarget === "resume"
          ? btn(esc(userAction.ctaLabel), () => post("resume"), "primary")
          : userAction.ctaTarget === "pivot"
            ? btn(esc(userAction.ctaLabel), openPivotModal, "primary")
            : pick(esc(userAction.ctaLabel), userAction.ctaTarget, "primary")
      }${
        userAction.criterionId
          ? btn("Solve in T3 ↗", () => solveInT3({ criterionId: userAction.criterionId }))
          : ""
      }${r.paused ? btn(userAction.kind === "pivot_required" ? "Continue patching (Resume)" : "Resume team", () => post("resume")) : ""}</div></section>`
    : "";
  const stageStripHtml = stageProgress?.stages?.length
    ? `<section class="stage-strip" aria-label="Stage progression">${stageProgress.stages
        .map((st) => {
          const isCurrent = stageProgress.currentStage === st.id;
          const cls = st.completed
            ? "done"
            : isCurrent
              ? "active"
              : st.unlocked
                ? "unlocked"
                : "locked";
          const badge = st.completed
            ? "✓ Proven"
            : !st.unlocked
              ? "🔒 Locked"
              : isCurrent
                ? "● Active Stage"
                : "Unlocked";
          const meta = st.goalTotal
            ? `${st.goalProven}/${st.goalTotal} core goals`
            : `${st.taskDone}/${st.taskTotal} tasks`;
          return `<div class="stage-pill st-${cls}"><div class="row" style="justify-content:space-between;gap:6px"><b>${esc(st.label)}</b><small>${esc(badge)}</small></div><div class="row" style="justify-content:space-between;gap:6px;margin-top:4px"><small>${esc(meta)}</small>${
            !st.unlocked
              ? btn(
                  "Unlock",
                  () => unlockStage(st.id),
                  "flat",
                  'style="padding:2px 6px;font-size:11px" title="Unlock stage (Human Lead override if earlier criteria are unproven)"',
                )
              : ""
          }</div></div>`;
        })
        .join("")}</section>`
    : "";
  $("#stage").innerHTML =
    userActionHero +
    stageStripHtml +
    (r.paused && !needsUser
      ? `<p class="warn">${esc(r.stopReason?.title || r.pausedReason || "Paused")} · ${pick("Review limits", "guard")}</p>`
      : "") +
    (criteriaIssues.length
      ? `<div class="warn" style="padding:10px 12px;border:1px solid var(--amber);border-radius:8px;margin-bottom:12px"><b>Orchestration &amp; Stage Alerts</b>${criteriaIssues.map((i) => `<p class="small" style="margin:4px 0">${esc(i.message)}</p>`).join("")}<div class="row" style="margin-top:6px">${criteriaSync?.pendingDirectorSync || criteriaSync?.driftedDocs?.length ? btn("Mark synced & ack v" + esc(criteriaSync?.version ?? 0), () => post("criteria-ack", { actor: "user", refreshSourceDocs: true })) : ""}${criteriaIssues.some((i) => i.code === "missing_goal_criteria") ? btn("+ Add goal criterion", () => criterion("goal")) : ""}</div></div>`
      : "") +
    (r.status === "failed"
      ? `<p class="failed">${esc(r.nodes[r.currentNode]?.error || "Execution failed")}</p>`
      : "") +
    heading(
      "Team",
      `<div class="row">${needsUser ? '<small class="dot warn">waiting for you</small>' : stamp(r.paused ? "paused" : r.status)}${pick(esc(guard.steersUsed) + " / " + esc(guard.steersMax) + " steers", "guard", "flat")}${pick(risks.length + " open risks", "risks", risks.length ? "warn" : "")}${btn("Pivot / Start Fresh", openPivotModal, "flat", 'title="Archive current approach and start clean Stage 1 prototype"')}</div>`,
    ) +
    renderTeamMap() +
    heading("Roadmap") +
    `<div class="board">${Object.entries(lanes)
      .map(([k, label], i) => {
        const cards = r.backlog.filter((b) => b.bucket === k);
        return `<section class="lane" data-lane="${k}"><div class="heading"><h3 class="dot ${["blue", "", "warn", "mint"][i]}">${label} <small>${cards.length}</small></h3>${btn("+", () => task(k), "flat", 'aria-label="Add to ' + label + '"')}</div>
 ${cards
   .map((b) => {
     const checks = b.acceptanceCriteria || [],
       pass = checks.filter((c) => c.status === "passed").length;
     return pick(
       `<span>${b.phase ? `<small class="stage-tag st-${esc(b.phase)}">${esc(b.phase)}</small> ` : ""}${esc(b.title)}</span><small>${esc(b.owner)}<b class="${checks.some((c) => c.status === "failed") ? "failed" : "mint"}">${checks.length ? pass + " / " + checks.length : ""}</b></small>${checks.length ? `<progress value="${pass}" max="${checks.length}"></progress>` : ""}`,
       "task:" + b.id,
       "block task",
       'draggable="true" data-id="' + esc(b.id) + '"',
     );
   })
   .join("")}</section>`;
      })
      .join("")}</div>`;
  const panel = $("#inspector"),
    scroll = panel.scrollTop,
    query = $("#q")?.value;
  panel.innerHTML = inspect();
  panel.scrollTop = scroll;
  if (selection === "search") search(query);
}
function roleState(key) {
  const activities = Object.values(r.activity || {})
    .filter((a) => a.role === key)
    .map((a) => ({
      role: a.role,
      model: a.model,
      state: a.state,
      text: a.work,
    }));
  const members = (r.teamMembers || []).filter(
    (m) => m.role === key && m.status !== "retired",
  );
  const latest =
    activities.find((x) => ["running", "blocked", "waiting"].includes(x.state)) ||
    activities.at(-1);
  const states = steps[key].map((k) => r.nodes[k].status);
  const memberActive = members.some((m) => m.status === "active");
  const state = r.paused
    ? "paused"
    : key === "auditor"
      ? r.auditorRunning
        ? "running"
        : r.healthStatus
      : states.find((s) =>
          ["running", "waiting_human", "failed"].includes(s),
        ) ||
        latest?.state ||
        (memberActive && key === "director" ? "active" : null) ||
        states.find((s) => s === "passed") ||
        "idle";
  return { state, statuses: activities, latest, members };
}
function renderTeamMap() {
  const roleKeys =
    Array.isArray(tpl?.roleOrder) && tpl.roleOrder.length
      ? tpl.roleOrder.filter((k) => Boolean(spec?.[k]))
      : ["director", "auditor", "thinking", "consolidator", "harness", "worker"].filter(
          (k) => Boolean(spec?.[k]),
        );
  const isFourRole = roleKeys.length === 4;
  const rs = Object.fromEntries(roleKeys.map((k) => [k, roleState(k)]));
  const links = isFourRole
    ? [
        { a: "director", b: "consolidator", x: 50, y: 24, d: "M 32 24 L 68 24" },
        { a: "director", b: "worker", x: 50, y: 50, d: "M 34 32 L 66 68" },
        { a: "consolidator", b: "worker", x: 75, y: 50, d: "M 75 36 L 75 64" },
        { a: "harness", b: "worker", x: 50, y: 76, d: "M 32 76 L 68 76" },
      ]
    : [
        { a: "director", b: "auditor", x: 50, y: 16, d: "M 32 16 L 68 16" },
        { a: "director", b: "thinking", x: 25, y: 33, d: "M 25 26 L 25 41" },
        { a: "thinking", b: "consolidator", x: 50, y: 50, d: "M 32 50 L 68 50" },
        { a: "auditor", b: "consolidator", x: 75, y: 33, d: "M 75 26 L 75 41" },
        { a: "consolidator", b: "worker", x: 75, y: 67, d: "M 75 59 L 75 74" },
        { a: "harness", b: "worker", x: 50, y: 84, d: "M 32 84 L 68 84" },
      ];
  const wireClass = (a, b) => {
    if (r.paused || !rs[a] || !rs[b]) return "";
    const sa = rs[a].state,
      sb = rs[b].state;
    if (sa === "running" || sb === "running") return "active";
    if (
      ["waiting_human", "pending review", "blocked"].includes(sa) ||
      ["waiting_human", "pending review", "blocked"].includes(sb)
    )
      return "warn";
    return "";
  };
  return `<div class="map${isFourRole ? " map-4" : ""}"><svg class="map-wires" viewBox="0 0 100 100" preserveAspectRatio="none">${links
    .map(
      (l) =>
        `<path class="wire ${wireClass(l.a, l.b)}" d="${l.d}" vector-effect="non-scaling-stroke"/>`,
    )
    .join("")}</svg>${roleKeys.map((k) => roleCard(k, rs[k])).join("")}
 ${links
   .filter((l) => spec?.[l.a] && spec?.[l.b])
   .map((l) => {
     const wc = wireClass(l.a, l.b);
     return pick(
       wc === "active" ? "● ↔" : "↔",
       "pair:" + l.a + ":" + l.b,
       "edge" + (wc === "active" ? " flowing" : wc === "warn" ? " warn" : ""),
       `style="left:${l.x}%;top:${l.y}%" title="${esc(spec[l.a].label + " ↔ " + spec[l.b].label)}"`,
     );
   })
   .join("")}</div>`;
}
function renderArtifacts(artifacts) {
  if (!Array.isArray(artifacts) || !artifacts.length) return "";
  return `<div class="artifact-grid">${artifacts
    .map((a) => {
      const href = `/api/runs/${encodeURIComponent(r.id)}/artifact?path=${encodeURIComponent(a.path)}`;
      if (a.kind === "image") {
        return `<figure class="artifact-card"><a href="${esc(href)}" target="_blank" rel="noreferrer"><img src="${esc(href)}" alt="${esc(a.label || a.path)}" loading="lazy" /></a><figcaption>${esc(a.label || a.path)}</figcaption></figure>`;
      }
      return `<a class="artifact-link" href="${esc(href)}" target="_blank" rel="noreferrer">📄 ${esc(a.label || a.path)}</a>`;
    })
    .join("")}</div>`;
}
function roleCard(key, info = roleState(key)) {
  const member = spec[key],
    { state, statuses, latest } = info;
  const cssState = state.replaceAll(" ", "-");
  const statusBadge =
    state === "running"
      ? `<span class="role-status-pill mint"><span class="role-spinner" aria-hidden="true"></span>Working</span>`
      : stamp(state === "unknown" ? "on request" : state);
  const workLines = statuses
    .filter(
      (x) =>
        x === latest || ["running", "waiting", "blocked"].includes(x.state),
    )
    .slice(0, 2);
  const workHtml = workLines.length
    ? workLines
        .map(
          (x) =>
            `<p class="role-work">${workLines.length > 1 ? esc(x.model) + " · " : ""}${esc(x.text)}</p>`,
        )
        .join("")
    : `<p class="role-work" style="color:var(--muted)">${esc(member.summary?.slice(0, 92) || "Standby")}</p>`;
  return pick(
    `<div class="row">${statusBadge}<small>${esc(latest?.model || member.model)}</small></div><b>${esc(member.label)}</b>${workHtml}`,
    key,
    `role st-${cssState}`,
  );
}
function reportFeed() {
  const rows = r.directorReports || [];
  return (
    rows
      .map(
        (x, i) =>
          `<article class="event ${x.author === "user" ? "user" : "director"}${i === 0 ? " latest" : ""}"><div class="row" style="justify-content:space-between;gap:6px"><h3>${esc(x.author === "user" ? "You" : spec.director?.label || "Director")}</h3>${i === 0 ? '<span class="latest-pill">Latest</span>' : ""}</div><time>${time(x.at)}${x.model && x.author !== "user" ? " · " + esc(x.model) : ""}</time><p>${esc(x.text)}</p></article>`,
      )
      .join("") ||
    "<p class=\"small\">No short reports posted yet. The top-level model posts brief checkpoint updates in its main thread.</p>"
  );
}
function toT3Href(raw) {
  if (!raw) return "";
  const str = String(raw).trim();
  const md = str.match(/\((t3-thread:\/\/v2\/([^/]+)\/([^)]+))\)/);
  if (md)
    return (
      "t3code://threads/" +
      encodeURIComponent(md[2]) +
      "/" +
      encodeURIComponent(md[3])
    );
  const direct = str.match(/^t3-thread:\/\/v2\/([^/]+)\/(.+)$/);
  if (direct)
    return (
      "t3code://threads/" +
      encodeURIComponent(direct[1]) +
      "/" +
      encodeURIComponent(direct[2])
    );
  const mdCode = str.match(/\((t3code:\/\/[^)]+)\)/);
  if (mdCode) return mdCode[1];
  return /^(https?:|t3code:)\/\//.test(str) ? str : "";
}
function link(url) {
  const href = toT3Href(url);
  return href
    ? `<a href="${esc(href)}" rel="noreferrer" target="_blank">Open thread ↗</a>`
    : "";
}
const details = (label, data) =>
  data
    ? `<details><summary>${esc(label)}</summary><pre>${esc(JSON.stringify(data, null, 2))}</pre></details>`
    : "";
function inspect() {
  const [kind, id, other] = selection.split(":");
  const directorMember = (r.teamMembers || []).find(
    (m) => m.role === "director" && m.status !== "retired",
  );
  const mainThreadLink =
    r.context?.controlThreadLink || directorMember?.link || null;
  if (kind === "thread" || kind === "history" || kind === "pair")
    return (
      heading(
        kind === "pair" ? "Team channel" : "Main thread",
        `<div class="row">${link(mainThreadLink)}${mainThreadLink && cfg.orchestrator?.available ? btn("Sync", () => post("sync-reports"), "flat", 'title="Sync latest messages from main thread"') : ""}${btn("+ Note", addReport, "flat", 'title="Add short report or note"')}</div>`,
      ) +
      (kind === "pair"
        ? `<p>${esc(spec[id].label)} ↔ ${esc(spec[other].label)}</p>`
        : `<small>Short reports from the top-level model · Main conversation between you and the team</small>`) +
      "<hr>" +
      reportFeed()
    );
  if (kind === "goal") {
    const contract = r.context?.contract || null;
    const provenCount = r.traceability.filter((t) => t.status === "proven").length;
    const riskCount = r.traceability.filter((t) => t.status === "risk").length;
    const docs = criteriaSync?.sourceDocs || [];
    return (
      heading(
        r.title,
        `<div class="row">${link(mainThreadLink)}${
          r.settled
            ? btn("↺ Reopen", () => settleGoal(r, false), "flat")
            : btn("✓ Settle", () => settleGoal(r, true), "flat")
        }</div>`,
      ) +
      `<small>${esc(tpl.name)} · ${esc(r.profile)} · ${provenCount}/${r.traceability.length} proven${riskCount ? ` · ${riskCount} at risk` : ""}${criteriaSync ? ` · criteria v${esc(criteriaSync.version)}` : ""}</small>` +
      `<p style="margin-top:12px;color:#e4ecf4">${esc(r.goal)}</p>` +
      (docs.length
        ? `<hr><h3>Linked design docs</h3>${docs.map((d) => `<p class="small">${esc(d.path)}</p>`).join("")}`
        : "") +
      (contract?.invariants?.length
        ? `<hr><details open><summary>Invariants (${contract.invariants.length})</summary>${contract.invariants.map((x) => `<p class="small">• ${esc(x)}</p>`).join("")}</details>`
        : "") +
      (contract?.outOfScope?.length
        ? `<details><summary>Out of scope (${contract.outOfScope.length})</summary>${contract.outOfScope.map((x) => `<p class="small">• ${esc(x)}</p>`).join("")}</details>`
        : "") +
      "<hr>" +
      pick("← Back to Main thread", "thread", "block")
    );
  }
  if (kind === "search")
    return (
      heading("Find anything") +
      '<input id="q" placeholder="Search roles, tasks, checks…" aria-label="Search"><div id="results"></div>'
    );
  if (kind === "guard")
    return (
      heading("Stop conditions") +
      `<p>${guard.steersUsed} of ${guard.steersMax} steers</p><p>${Math.round(guard.minutesUsed)} of ${guard.minutesMax} active minutes</p><p>${esc(r.stopReason?.detail)}</p>` +
      btn(
        tpl.humanReviewAction || "Freeze for review",
        () => post("freeze-review"),
        "block",
      ) +
      btn(
        "Extend by 10 steers and 60 min · Resume",
        () => post("extend-budget"),
        "block",
      )
    );
  if (kind === "checkpoints")
    return (
      heading("Checkpoints") +
      "<p>Rewind restores workflow state. Files and external threads stay unchanged.</p>" +
      r.history
        .map((h) =>
          btn(
            esc(h.label) + "<br>" + time(h.at),
            () => {
              if (
                confirm(
                  "Restore this checkpoint and discard later workflow checkpoints?",
                )
              )
                return post("rewind", { checkpointIndex: h.index });
            },
            "block",
            r.paused ? "" : "disabled",
          ),
        )
        .join("") +
      (r.paused ? "" : "<small>Pause before rewinding.</small>")
    );
  if (kind === "gate" && r.status !== "waiting_human")
    return heading("Decision recorded") + reportFeed();
  if (kind === "gate") {
    const design = r.currentNode === "gate_design";
    return (
      heading(design ? "Approve brief" : tpl.humanReviewLabel) +
      `<pre>${esc(JSON.stringify(design ? r.context.contract : r.context.deliveryResult, null, 2))}</pre>` +
      btn(
        design ? "Approve" : "Accept",
        () => post("gate", { action: design ? "approve" : "accept" }),
        "primary",
      ) +
      btn("Request changes", () =>
        ask("Request changes", field("notes", "Feedback"), (data) =>
          post("gate", { action: design ? "revise" : "feedback", ...data }),
        ),
      )
    );
  }
  if (kind === "risks")
    return (
      heading("Risk register", btn("+ Risk", risk)) +
      r.risks
        .map(
          (x) =>
            `<hr><h3>${esc(x.title)}</h3><small>${esc(x.severity)} · ${esc(x.owner)}</small><p>${esc(x.detail)}</p>` +
            choices(
              {
                open: "Open",
                investigating: "Investigate",
                mitigating: "Mitigate",
                resolved: "Resolved",
              },
              x.status,
              (status) =>
                ask(
                  "Update risk",
                  field("resolutionNote", "Evidence or next step"),
                  (data) => post("risks", { ...x, status, ...data }),
                ),
            ) +
            (x.history || [])
              .map(
                (h) =>
                  `<p class="small">${time(h.at)} · ${esc(h.status)}<br>${esc(h.note)}</p>`,
              )
              .join("") +
            `<div class="row" style="margin-top:8px">${
              x.solvingThread?.link
                ? `<a href="${esc(toT3Href(x.solvingThread.link))}" rel="noreferrer" target="_blank" class="primary">Open solving session in T3 ↗</a>`
                : btn("Solve in T3 ↗", () => solveInT3({ riskId: x.id }), "primary")
            }${
              x.linkedTaskId
                ? pick("View linked task", "task:" + x.linkedTaskId)
                : btn("Create mitigation task", () => mitigate(x))
            }</div>`,
        )
        .join("")
    );
  if (kind === "criterion") {
    const c = r.traceability[id];
    if (!c) return "";
    const tier = c.tier === "goal" ? "goal" : "milestone";
    const openRisks = (r.risks || []).filter((x) => x.status !== "resolved");
    const explicitIds = new Set(c.linkedRiskIds || []);
    const words = `${c.title} ${c.rule} ${c.check}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4);
    const matchedRisks = openRisks.filter(
      (rk) =>
        explicitIds.has(rk.id) ||
        rk.linkedCriterionId === c.id ||
        words.some((w) =>
          `${rk.title} ${rk.detail}`.toLowerCase().includes(w),
        ),
    );
    const riskBox =
      c.status === "risk" || c.riskReason
        ? `<div class="warn" style="margin:12px 0;padding:12px;border:1px solid #ff979966;border-radius:9px;background:rgba(255,151,153,0.08)"><div class="row" style="justify-content:space-between;margin-bottom:6px"><b class="failed">⚠ Needs your input</b></div><p style="margin:0;color:#f3e1e1">${c.riskReason ? esc(c.riskReason) : "Flagged at risk without an AI explanation yet. Check related open risks below."}</p>${
            matchedRisks.length
              ? `<hr style="margin:10px 0"><small>Related open risks (${matchedRisks.length})</small>${matchedRisks
                  .map(
                    (rk) =>
                      `<p class="small" style="margin:6px 0 0"><b class="${rk.severity === "high" ? "failed" : "warn"}">${esc(rk.severity)}</b> · ${esc(rk.title)}${rk.detail ? `<br><span style="color:var(--muted)">${esc(rk.detail)}</span>` : ""}</p>`,
                  )
                  .join("")}`
              : ""
          }<div class="row" style="margin-top:10px">${
            c.solvingThread?.link
              ? `<a href="${esc(toT3Href(c.solvingThread.link))}" rel="noreferrer" target="_blank" class="primary">Open solving session in T3 ↗</a>`
              : btn("Solve in T3 ↗", () => solveInT3({ criterionId: c.id }), "primary")
          }${openRisks.length ? pick(`Open risk register (${openRisks.length})`, "risks") : ""}</div></div>`
        : "";
    return (
      heading(c.title) +
      `<small>${tier === "goal" ? "High-level goal outcome" : "Milestone / task check"}${c.phase ? ` · Stage: ${esc(c.phase)}` : ""}</small>` +
      choices(
        { goal: "Goal outcome", milestone: "Milestone check" },
        tier,
        (nextTier) => post("link-thread", { ...c, tier: nextTier }),
      ) +
      riskBox +
      `<p>${esc(c.rule)}</p><h3>Success check</h3><p>${esc(c.check)}</p>` +
      (c.falsifier
        ? `<h3>Falsifier (degenerate failure to rule out)</h3><p class="warn">${esc(c.falsifier)}</p>`
        : `<p class="small warn">No falsifier defined yet — add one so loose metrics cannot pass a broken system.</p>`) +
      (c.evidence
        ? `<h3>Observed evidence</h3><p class="mint">${esc(c.evidence)}</p>`
        : "") +
      renderArtifacts(c.artifacts) +
      choices(
        { open: "Open", testing: "Testing", risk: "Risk", proven: "Proven" },
        c.status,
        (status) => {
          if (status === "proven" && tier === "goal" && (!c.evidence || !c.falsifier)) {
            return ask(
              "Verify goal criterion",
              field("evidence", "Observed whole-artifact / trajectory evidence") +
                (!c.falsifier ? field("falsifier", "Falsifier ruled out") : ""),
              (d) => post("link-thread", { ...c, tier, status, ...d }),
            );
          }
          return post("link-thread", { ...c, tier, status });
        },
      ) +
      "<hr>" +
      link(c.link)
    );
  }
  if (kind === "task") {
    const b = r.backlog.find((x) => "task:" + x.id === selection);
    if (!b) return "Task unavailable";
    return (
      heading(b.title) +
      `<p>${esc(b.notes)}</p><p>${esc(b.owner)} · ${link(b.sourceLink)}</p>` +
      choices(lanes, b.bucket, (k) => move(b, k)) +
      "<hr>" +
      heading(
        "Acceptance",
        btn("+ Check", () =>
          ask("New check", field("text", "Pass condition"), (d) =>
            post("task-criterion", { taskId: b.id, ...d }),
          ),
        ),
      ) +
      (b.acceptanceCriteria || [])
        .map(
          (c) =>
            `<p>${esc(c.text)}</p>` +
            choices(
              { pending: "Pending", passed: "Pass", failed: "Fail" },
              c.status,
              (status) =>
                post("task-criterion", {
                  taskId: b.id,
                  criterionId: c.id,
                  status,
                }),
            ) +
            `<small>${esc(c.evidence)}</small><hr>`,
        )
        .join("") +
      r.risks
        .filter((x) => x.linkedTaskId === b.id)
        .map((x) => pick(esc(x.title), "risks", "block warn"))
        .join("")
    );
  }
  const s = spec[kind];
  if (!s) return "";
  const audit = r.healthAudits.at(-1);
  const latestCritic = (r.criticReviews || []).at(-1);
  const memberLinks = (r.teamMembers || [])
    .filter((m) => m.role === kind && m.status !== "retired" && m.link)
    .map((m) => link(m.link));
  const stepLinks = (steps[kind] || [])
    .flatMap((k) => r.nodes[k]?.threads || [])
    .map((t) => link(t.link));
  const threadLinks = [...new Set([...memberLinks, ...stepLinks])].filter(Boolean);
  const roleFacts = Object.values(r.activity || {}).filter((a) => a.role === kind);
  return (
    heading(s.label) +
    `<p>${esc(s.summary)}</p><small>${esc(s.model)} · ${esc(s.effort)}</small>` +
    (kind === "consolidator" && latestCritic
      ? `<div class="critic-box"><div class="row" style="justify-content:space-between"><b>Latest Critic Verdict: <span class="${latestCritic.verdict === "PASS" ? "mint" : latestCritic.verdict === "REVISE" ? "warn" : "failed"}">${esc(latestCritic.verdict)}</span></b><small>${time(latestCritic.at)}</small></div><div class="critic-badges"><span class="${latestCritic.wholeArtifactInspected ? "mint" : "failed"}">${latestCritic.wholeArtifactInspected ? "✓" : "✗"} Whole artifact</span><span class="${latestCritic.trajectoryVerified ? "mint" : "failed"}">${latestCritic.trajectoryVerified ? "✓" : "✗"} Trajectory</span><span class="${!latestCritic.proxyGamingDetected ? "mint" : "failed"}">${!latestCritic.proxyGamingDetected ? "✓" : "✗"} No gaming</span><span class="${latestCritic.foundationViable ? "mint" : "failed"}">${latestCritic.foundationViable ? "✓" : "✗"} Foundation viable</span></div>${latestCritic.downgradeNote ? `<p class="small warn">${esc(latestCritic.downgradeNote)}</p>` : ""}${latestCritic.rubricAuditNote ? `<p class="small">${esc(latestCritic.rubricAuditNote)}</p>` : ""}${latestCritic.targetedFix ? `<p class="small"><b>Next fix:</b> ${esc(latestCritic.targetedFix)}</p>` : ""}${renderArtifacts(latestCritic.artifacts)}</div>`
      : "") +
    (kind === "auditor" || (kind === "consolidator" && !spec.auditor)
      ? btn(
          r.auditorRunning ? "Auditing…" : "Run health audit now",
          () => post("health-audit"),
          "block",
          r.auditorRunning ? "disabled" : "",
        ) +
        esc(r.auditorError) +
        (audit
          ? `<p>${esc(audit.headline)}</p><p>${esc(audit.recommendedAction)}</p>` +
            link(audit.link)
          : "")
      : "") +
    (kind === "thinking" ? btn("+ Explore an idea", think, "block") : "") +
    (threadLinks.length ? `<div class="row" style="margin:10px 0">${threadLinks.join(" ")}</div>` : "") +
    (roleFacts.length
      ? `<hr>${roleFacts.map((f) => `<p class="small"><b>${esc(f.state)}</b> · ${esc(f.model)}<br>${esc(f.work)}</p>`).join("")}`
      : "") +
    `<details><summary>Responsibilities and checks</summary>${["owns", "neverTouches", "criteria"].map((k) => `<h3>${{ owns: "Owns", neverTouches: "Out of scope", criteria: "Success checks" }[k]}</h3>` + (s[k] || []).map((x) => `<p>${esc(x.title ? x.title + " · " + x.detail : x)}</p>`).join("")).join("")}</details>` +
    (kind === "harness"
      ? details("Verification", r.nodes.det_gate.output)
      : "") +
    "<hr>" +
    heading("Main thread") +
    reportFeed()
  );
}
function field(name, label, optional = false) {
  return `<label>${esc(label)}<input name="${name}" ${optional ? "" : "required"}></label>`;
}
function ask(title, html, fn) {
  const d = $("dialog"),
    form = $("form");
  form.innerHTML =
    heading(title) +
    html +
    '<div class="row"><button class="primary">Continue</button><button type="button" id="cancel">Cancel</button></div><p class="warn"></p>';
  $("#cancel").onclick = () => d.close();
  const target = r.id;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (target !== r.id) return d.close();
    const ok = form.querySelector(".primary");
    ok.disabled = true;
    try {
      await fn(Object.fromEntries(new FormData(form)));
      d.close();
    } catch (err) {
      form.querySelector("p.warn").textContent = err.message;
    } finally {
      ok.disabled = false;
    }
  };
  d.showModal();
}
function newRun() {
  ask(
    "New run",
    `<label>Template<select name="templateId">${options(
      Object.values(cfg.templates).map((t) => [t.id, t.name]),
      cfg.defaultTemplate,
    )}</select></label>
 <label>Mode<select name="mode"><option value="demo">Interactive sample</option><option value="observer">Connected board · agent reports</option><option value="dry-run">Preview · simulated workflow</option><option value="live" ${cfg.orchestrator.available ? "" : "disabled"}>Live · requires T3 bridge</option></select></label>
 <div id="custom" hidden>${field("title", "Name", true)}${field("goal", "Goal", true)}${field("question", "Design question (optional)", true)}<label>Profile<select name="profile">${options(
   Object.entries(cfg.config.profiles).map(([v, p]) => [v, p.label]),
   cfg.config.defaultProfile,
 )}</select></label></div>`,
    async (data) => {
      if (data.mode !== "demo" && (!data.title.trim() || !data.goal.trim()))
        throw Error("Enter a name and a goal.");
      if (
        data.mode === "live" &&
        !confirm(
          "Start live threads? This may spend tokens, run configured commands and change the configured repository.",
        )
      )
        throw Error("Launch cancelled");
      const result = await api(
        data.mode === "demo"
          ? "runs/demo"
          : data.mode === "observer"
            ? "runs/import-live"
            : "runs",
        {
          ...data,
          designQuestions: data.question ? [data.question] : [],
        },
      );
      selection = "thread";
      await load(result.run.id);
    },
  );
  $("[name=mode]").onchange = (e) =>
    ($("#custom").hidden = e.target.value === "demo");
}
function task(bucket) {
  const defaultStage = stageProgress?.currentStage || "core";
  ask(
    "Add task",
    field("title", "Task") +
      `<label>Stage<select name="phase">${options(
        [
          ["core", "1 · Core Proof"],
          ["reliability", "2 · Reliability & Edge Cases"],
          ["polish", "3 · Interface & Delivery"],
        ],
        defaultStage,
      )}</select></label>` +
      field("owner", "Owner (defaults to Lead Builder)", true) +
      field("notes", "Notes", true) +
      field("check", "Acceptance check", true),
    (d) =>
      post("backlog", {
        ...d,
        bucket,
        owner: d.owner || "Lead Builder",
        acceptanceCriteria: d.check ? [d.check] : [],
      }),
  );
}
function unlockStage(stage) {
  ask(
    `Unlock stage · ${stage}`,
    `<p class="small">Unlocks Stage "${esc(stage)}" so tasks in this stage can be activated. Only override if you deliberately accept proceeding before earlier criteria are proven.</p>` +
      field("reason", "Reason / decision note", true),
    (d) => post("stage", { stage, reason: d.reason || "", force: true }),
  );
}
function openPivotModal() {
  ask(
    "Foundation Pivot · Start Fresh Approach",
    `<p class="small">Archives active &amp; up-next tasks as reference history, records lessons learned, resets patch counters, and starts a clean Stage 1 Core task.</p>` +
      `<label>Lessons learned from prior attempt<textarea name="lessonsLearned" placeholder="What broke or proved structurally fragile?"></textarea></label>` +
      `<label>Fresh hypothesis / clean model direction<textarea name="freshHypothesis" required placeholder="Smallest coherent first-principles model to test first…"></textarea></label>` +
      field("resetTaskTitle", "First Stage 1 Core task", true) +
      field("resetTaskCheck", "Whole-artifact / trajectory check", true),
    (d) => post("pivot", { ...d, resume: true }),
  );
}
async function openBriefModal() {
  const brief = await api("runs/" + encodeURIComponent(r.id) + "/brief");
  const d = $("dialog"),
    form = $("form");
  form.innerHTML =
    heading(`Stage-Locked Team Brief · ${brief.stageLabel}`) +
    `<p class="small">Copy these charters when launching Lead Builder or Independent Critic threads so every session stays stage-gated, WIP=1, and polling-free.</p>` +
    `<h3>Lead Builder Charter</h3><textarea id="brief-builder" readonly style="min-height:140px;font-size:12px">${esc(brief.builderBrief)}</textarea>` +
    `<div class="row" style="margin:6px 0 12px"><button type="button" class="primary" id="copy-builder">Copy Builder Brief</button></div>` +
    `<h3>Independent Critic Charter</h3><textarea id="brief-critic" readonly style="min-height:140px;font-size:12px">${esc(brief.criticBrief)}</textarea>` +
    `<div class="row" style="margin-top:6px"><button type="button" class="primary" id="copy-critic">Copy Critic Brief</button><button type="button" id="cancel">Close</button></div>`;
  $("#cancel").onclick = () => d.close();
  $("#copy-builder").onclick = async () => {
    await navigator.clipboard.writeText(brief.builderBrief).catch(() => {});
    notice("Copied Lead Builder brief.");
  };
  $("#copy-critic").onclick = async () => {
    await navigator.clipboard.writeText(brief.criticBrief).catch(() => {});
    notice("Copied Independent Critic brief.");
  };
  d.showModal();
}
function risk() {
  ask("New risk", field("title", "Risk") + field("detail", "Impact"), (d) =>
    post("risks", d),
  );
}
function addReport() {
  ask(
    "Post to main thread",
    `<label>Short report or note<textarea name="text" required placeholder="Brief update, decision, or checkpoint note…"></textarea></label>`,
    (d) => post("report", { author: "user", text: d.text }),
  );
}
function criterion(defaultTier = "goal") {
  ask(
    defaultTier === "goal" ? "New goal criterion" : "New milestone check",
    `<label>Tier<select name="tier">${options(
      [
        ["goal", "Goal outcome (high-level, enduring)"],
        ["milestone", "Milestone / task check"],
      ],
      defaultTier === "milestone" ? "milestone" : "goal",
    )}</select></label>` +
      `<label>Stage<select name="phase">${options(
        [
          ["core", "1 · Core Proof"],
          ["reliability", "2 · Reliability & Edge Cases"],
          ["polish", "3 · Interface & Delivery"],
        ],
        stageProgress?.currentStage || "core",
      )}</select></label>` +
      field("title", "Name") +
      field("rule", "Outcome or rule") +
      field("check", "How to verify (whole artifact & trajectory)") +
      field("falsifier", "Falsifier (what degenerate/frozen failure looks like)"),
    (d) => post("link-thread", { ...d, status: "open" }),
  );
}
function think() {
  const directHref = toT3Href(
    r.thinkingThreads?.[0]?.link ||
      r.context?.controlThreadLink ||
      r.nodes?.design?.threads?.[0]?.link ||
      r.nodes?.evaluator?.threads?.[0]?.link,
  );
  if (directHref) {
    window.location.href = directHref;
    notice("Opening thread in T3 Code…");
    return;
  }
  ask(
    "Explore an idea",
    `<p class="small">Launches a read-only Thinking Partner thread to explore a topic or limitation.</p>` +
      field("topic", "Topic or question") +
      field("contextNotes", "Starting context", true),
    async (d) => {
      const id = r.id;
      const res = await api("runs/" + encodeURIComponent(id) + "/think", d);
      await load(id);
      const href = toT3Href(res.thread?.link);
      if (href) {
        window.location.href = href;
        notice("Opened Thinking Partner thread in T3 Code.");
      } else {
        notice("Thinking Partner thread queued.");
      }
    },
  );
}
async function solveInT3(payload) {
  const id = r.id;
  const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);
  notice("Launching dedicated problem-solving session in T3 Code…");
  const res = await api("runs/" + encodeURIComponent(id) + "/risk-session", payload);
  await load(id);
  const href = toT3Href(res.thread?.link);
  if (href && isLocal) {
    window.location.href = href;
    notice("Opened solving session in T3 Code.");
  } else {
    notice("Solving session launched — open it in T3 Code.");
  }
}
async function mitigate(x) {
  const id = crypto.randomUUID();
  await post("backlog", { title: "Mitigate: " + x.title, id });
  await post("risks", { ...x, linkedTaskId: id });
}
async function move(b, bucket) {
  if (
    bucket === "done" &&
    b.acceptanceCriteria?.some((c) => c.status !== "passed") &&
    !confirm("Some checks have not passed. Move to Done anyway?")
  )
    return;
  await post("backlog", { ...b, bucket });
}
function search(query = "") {
  const input = $("#q");
  input.oninput = () => {
    $("#results").innerHTML = [
      ...Object.entries(spec).map(([k, s]) => [s.label, k]),
      ...r.backlog.map((x) => [x.title, "task:" + x.id]),
      ...r.traceability.map((x, i) => [x.title, "criterion:" + i]),
      ["Goal details", "goal"],
      ["Risk register", "risks"],
      ["Main thread", "thread"],
      ["Stop conditions", "guard"],
    ]
      .filter(([l]) => l.toLowerCase().includes(input.value.toLowerCase()))
      .map(([l, k]) => pick(esc(l), k, "block"))
      .join("");
  };
  input.value = query;
  input.oninput();
  input.focus();
}
function report(err) {
  notice(err.message);
}
document.onclick = (e) => {
  const b = e.target.closest("[data-a]");
  if (b) Promise.resolve().then(actions[b.dataset.a]).catch(report);
};
document.onkeydown = (e) => {
  if (e.ctrlKey && e.key.toLowerCase() === "k" && !$("dialog").open) {
    e.preventDefault();
    select("search");
  }
};
document.ondragstart = (e) => {
  const b = e.target.closest(".task");
  if (b) e.dataTransfer.setData("text/plain", b.dataset.id);
};
document.ondragover = (e) => {
  const lane = e.target.closest(".lane");
  if (lane) {
    e.preventDefault();
    lane.classList.add("over");
  }
};
document.ondragleave = (e) =>
  e.target.closest(".lane")?.classList.remove("over");
document.ondrop = (e) => {
  const lane = e.target.closest(".lane");
  if (lane) {
    e.preventDefault();
    lane.classList.remove("over");
    const task = r.backlog.find(
      (x) => x.id === e.dataTransfer.getData("text/plain"),
    );
    if (task) move(task, lane.dataset.lane).catch(report);
  }
};
for (const split of document.querySelectorAll(".split")) {
  const side = split.dataset.side;
  const resize = (value) => {
    document.documentElement.style.setProperty("--" + side, value);
    localStorage.setItem("studio." + side, value);
  };
  resize(localStorage.getItem("studio." + side) || "");
  split.ondblclick = () => resize("");
  split.onpointerdown = (e) => {
    split.setPointerCapture(e.pointerId);
    split.onpointermove = (p) =>
      resize(
        Math.min(
          innerWidth * 0.3,
          Math.max(180, side === "left" ? p.clientX : innerWidth - p.clientX),
        ) + "px",
      );
  };
  split.onlostpointercapture = () => (split.onpointermove = null);
}
try {
  cfg = await api("config");
  sleepState = cfg.sleepWhenDone || sleepState;
  remoteState = cfg.remote || remoteState;
  await load(localStorage.getItem("studio.run"));
  const events = new EventSource("/api/events");
  let reload;
  events.addEventListener("run:update", () => {
    clearTimeout(reload);
    reload = setTimeout(() => load().catch(report), 160);
  });
  events.addEventListener("sleep:update", (e) => {
    try {
      sleepState = JSON.parse(e.data);
      render();
    } catch {}
  });
  events.addEventListener("remote:update", (e) => {
    try {
      remoteState = JSON.parse(e.data);
      render();
    } catch {}
  });
  events.onopen = () => load().catch(report);
  events.onerror = () => notice("Reconnecting to Studio…");
} catch (err) {
  $("#stage").textContent = err.message;
}
