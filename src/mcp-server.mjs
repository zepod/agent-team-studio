import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { StudioEngine } from "./engine.mjs";
import { loadWorkspaceConfig } from "./server.mjs";
import { loadTemplates } from "./templates.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const RUNS_DIR = path.join(ROOT, "runs");
const TEMPLATES_DIR = path.join(ROOT, "templates");
const API_BASE = process.env.STUDIO_API_URL || "http://127.0.0.1:4321";

const config = loadWorkspaceConfig();
const templates = loadTemplates(TEMPLATES_DIR);

const TOOLS = [
  {
    name: "studio_status",
    description:
      "Inspect Agent Team Studio runs, active template, Kanban progress, open risks, and waiting gates.",
    inputSchema: { type: "object", properties: { runId: { type: "string" } } },
  },
  {
    name: "studio_start",
    description:
      "Start a new Agent Team Studio goal run using a team template (default: focused-team).",
    inputSchema: {
      type: "object",
      properties: {
        templateId: {
          type: "string",
          description:
            "Template ID from templates/ (default: focused-team; also game-dev, software-engineering, research-simulation).",
        },
        presetId: { type: "string" },
        title: { type: "string" },
        goal: { type: "string" },
        designQuestions: { type: "array", items: { type: "string" } },
        mode: { type: "string", enum: ["dry-run", "live"] },
        profile: { type: "string", enum: ["lean", "balanced", "deep"] },
      },
    },
  },
  {
    name: "studio_approve",
    description: "Approve the waiting Contract at the Sign-Off Gate.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" }, notes: { type: "string" } },
    },
  },
  {
    name: "studio_revise",
    description:
      "Request revisions to the Contract before implementation starts.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" }, notes: { type: "string" } },
      required: ["notes"],
    },
  },
  {
    name: "studio_accept",
    description:
      "Accept the delivered milestone at the human Review / Playtest Gate.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" }, notes: { type: "string" } },
    },
  },
  {
    name: "studio_feedback",
    description:
      "Send review/playtest feedback to seed the next milestone cycle.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" }, notes: { type: "string" } },
      required: ["notes"],
    },
  },
  {
    name: "studio_spawn_thinking",
    description:
      "Launch a read-only Thinking Partner thread to explore an idea or limitation.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        topic: { type: "string" },
        contextNotes: { type: "string" },
      },
      required: ["topic"],
    },
  },
  {
    name: "studio_hand_to_consolidator",
    description:
      "Hand a settled Thinking Partner rule & check to the Consolidator (updates Criteria Matrix & optional Kanban task).",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        threadId: { type: "string" },
        link: { type: "string" },
        title: { type: "string" },
        rule: { type: "string" },
        check: { type: "string" },
        falsifier: {
          type: "string",
          description:
            "Concrete degenerate, frozen, or gamed outcome that disproves this criterion.",
        },
        phase: {
          type: "string",
          enum: ["core", "interface", "delivery"],
        },
        tier: { type: "string", enum: ["goal", "milestone"] },
        status: { type: "string", enum: ["proven", "testing", "open", "risk"] },
        backlogTitle: { type: "string" },
        backlogBucket: {
          type: "string",
          enum: ["active", "next", "deferred", "done"],
        },
        backlogNotes: { type: "string" },
        notifyConsolidator: { type: "boolean" },
      },
      required: ["title", "rule", "check"],
    },
  },
  {
    name: "studio_health_audit",
    description:
      "Trigger an on-request Team Health Audit to evaluate overall convergence and raise risks.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" }, reason: { type: "string" } },
    },
  },
  {
    name: "studio_record_health_audit",
    description:
      "Record a completed Team Health Audit result (green/amber/red, trajectory, risks, recommendation).",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        health: { type: "string", enum: ["green", "amber", "red"] },
        trajectory: {
          type: "string",
          enum: ["converging", "oscillating", "drifting", "stalled"],
        },
        headline: { type: "string" },
        summary: { type: "string" },
        risks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              severity: { type: "string", enum: ["high", "medium", "low"] },
              title: { type: "string" },
              detail: { type: "string" },
            },
            required: ["severity", "title", "detail"],
          },
        },
        recommendedAction: { type: "string" },
        threadId: { type: "string" },
        link: { type: "string" },
        model: { type: "string" },
      },
      required: [
        "health",
        "trajectory",
        "headline",
        "summary",
        "risks",
        "recommendedAction",
      ],
    },
  },
  {
    name: "studio_update_backlog",
    description:
      "Add or update a Kanban roadmap task and its per-task intermediate acceptance criteria.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        id: { type: "string" },
        title: { type: "string" },
        bucket: {
          type: "string",
          enum: ["active", "next", "deferred", "done"],
        },
        phase: {
          type: "string",
          enum: ["core", "reliability", "polish", "interface", "delivery"],
          description:
            "Stage gate: 'core' (Stage 1 · Prove the Core), 'reliability' (Stage 2 · Generalize & Stress-Test), 'polish' (Stage 3 · Interface & Delivery; 'interface'/'delivery' map to 'polish').",
        },
        owner: { type: "string" },
        sourceLink: { type: "string" },
        notes: { type: "string" },
        overrideStageGate: {
          type: "boolean",
          description:
            "Human Lead override to activate a later-stage task before earlier core criteria are proven.",
        },
        overrideWip: {
          type: "boolean",
          description:
            "Explicit override to allow more than maxActiveTasks (default 1) active tasks simultaneously.",
        },
        acceptanceCriteria: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              text: { type: "string" },
              status: { type: "string", enum: ["pending", "passed", "failed"] },
              evidence: { type: "string" },
            },
            required: ["text"],
          },
        },
      },
      required: ["title", "bucket"],
    },
  },
  {
    name: "studio_update_risk",
    description:
      "Create or advance a risk through Open -> Investigating -> Mitigating -> Resolved.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        id: { type: "string" },
        title: { type: "string" },
        detail: { type: "string" },
        severity: { type: "string", enum: ["high", "medium", "low"] },
        status: {
          type: "string",
          enum: ["open", "investigating", "mitigating", "resolved"],
        },
        owner: { type: "string" },
        source: { type: "string" },
        linkedTaskId: { type: "string" },
        resolutionNote: { type: "string" },
      },
      required: ["status"],
    },
  },
  {
    name: "studio_link_thread",
    description:
      "Link an exploration thread or criterion into the Criteria Matrix (tier: 'goal' for enduring high-level outcomes, 'milestone' for task/build checks).",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        threadId: { type: "string" },
        link: { type: "string" },
        title: { type: "string" },
        rule: { type: "string" },
        check: { type: "string" },
        falsifier: {
          type: "string",
          description:
            "Concrete degenerate, frozen, or gamed outcome that disproves this criterion.",
        },
        evidence: {
          type: "string",
          description:
            "Observed whole-artifact / lifecycle trajectory evidence required before marking a goal criterion 'proven'.",
        },
        artifacts: {
          type: "array",
          description:
            "Visual screenshots, trajectory CSVs, or raw output files backing this criterion.",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              label: { type: "string" },
              kind: {
                type: "string",
                enum: ["image", "data", "trajectory", "diff", "file"],
              },
            },
            required: ["path"],
          },
        },
        phase: {
          type: "string",
          enum: ["core", "reliability", "polish", "interface", "delivery"],
        },
        tier: { type: "string", enum: ["goal", "milestone"] },
        status: {
          type: "string",
          enum: ["proven", "testing", "open", "risk"],
          description:
            "Use 'risk' ONLY when there is high confidence that without user intervention the team may not solve it or may solve it poorly given context. Otherwise use 'testing' or 'open'.",
        },
        riskReason: {
          type: "string",
          description:
            "Required by AI when status='risk': explain what decision, tradeoff, or intervention is needed from the user.",
        },
        linkedRiskIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional IDs of related entries in the Risk register.",
        },
        updatedBy: { type: "string" },
        acknowledgeByDirector: { type: "boolean" },
        overrideEvidence: { type: "boolean" },
      },
      required: ["title", "rule", "check"],
    },
  },
  {
    name: "studio_update_criteria",
    description:
      "Update high-level goal criteria ('goal') and/or milestone checks ('milestone') as a single source of truth, link repo design docs for drift detection, bump criteriaSync version, and optionally notify the Director.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        goal: { type: "string" },
        replaceTier: { type: "string", enum: ["goal", "milestone", "all"] },
        sourceDocs: {
          type: "array",
          description:
            "Repo-relative design doc paths (e.g. 'Design/LivingWoodland.md') hashed to detect doc-vs-board criteria drift.",
          items: { type: "string" },
        },
        criteria: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              tier: { type: "string", enum: ["goal", "milestone"] },
              title: { type: "string" },
              rule: { type: "string" },
              check: { type: "string" },
              falsifier: {
                type: "string",
                description:
                  "Concrete degenerate, frozen, or gamed failure mode that disproves this criterion.",
              },
              evidence: {
                type: "string",
                description:
                  "Concrete observed whole-artifact / lifecycle evidence (required before marking a goal criterion 'proven').",
              },
              artifacts: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    path: { type: "string" },
                    label: { type: "string" },
                    kind: {
                      type: "string",
                      enum: ["image", "data", "trajectory", "diff", "file"],
                    },
                  },
                  required: ["path"],
                },
              },
              phase: {
                type: "string",
                enum: ["core", "reliability", "polish", "interface", "delivery"],
              },
              status: {
                type: "string",
                enum: ["proven", "testing", "open", "risk"],
                description:
                  "Use 'risk' ONLY when there is high confidence that without user intervention the team may not solve it or may solve it poorly given context.",
              },
              riskReason: {
                type: "string",
                description:
                  "Required by AI when status='risk': explain what decision, tradeoff, or intervention is needed from the user.",
              },
              linkedRiskIds: {
                type: "array",
                items: { type: "string" },
              },
              threadId: { type: "string" },
              link: { type: "string" },
            },
            required: ["title"],
          },
        },
        updatedBy: { type: "string" },
        acknowledgeByDirector: { type: "boolean" },
        notifyDirector: { type: "boolean" },
        overrideEvidence: { type: "boolean" },
        summary: { type: "string" },
      },
    },
  },
  {
    name: "studio_ack_criteria",
    description:
      "Acknowledge the latest Studio criteria version (e.g. by the Director after reviewing updated criteria or reconciled design docs) to clear criteria_director_desync / criteria_source_doc_drift.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        version: { type: "integer", minimum: 0 },
        actor: { type: "string" },
        note: { type: "string" },
        refreshSourceDocs: { type: "boolean" },
      },
    },
  },
  {
    name: "studio_pop_webhook_action",
    description:
      "Pop the next queued webhook action payload (pause_team, resume_team, health_audit, spawn_thinking).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "studio_pause",
    description:
      "Pause workflow progression and request external interruption via the configured webhook.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" }, reason: { type: "string" } },
    },
  },
  {
    name: "studio_resume",
    description: "Resume a paused team from its preserved checkpoint.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" }, resumeNote: { type: "string" } },
    },
  },
  {
    name: "studio_reconcile",
    description:
      "Validate and reconcile a team against its teamDefinition (ensuring required roles, T3 thread representation, single writer, no disallowed polling, and acceptance criteria on active tasks).",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        teamDefinition: {
          type: "object",
          properties: {
            coordinationMode: {
              type: "string",
              enum: ["continuous-coaching", "event-driven"],
            },
            leadershipCheckInMinutes: { type: "integer", minimum: 0 },
            requireLeadershipSchedule: { type: "boolean" },
            singleWriter: { type: "boolean" },
            allowPollingSchedules: { type: "boolean" },
            requireTaskCriteria: { type: "boolean" },
            requireMemberThreads: { type: "boolean" },
            requiredRoles: { type: "array", items: { type: "string" } },
          },
        },
        teamMembers: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              role: { type: "string" },
              label: { type: "string" },
              threadId: { type: "string" },
              link: { type: "string" },
              model: { type: "string" },
              scheduleIds: { type: "array", items: { type: "string" } },
              status: { type: "string", enum: ["active", "paused", "retired"] },
            },
          },
        },
        pruneDisallowedSchedules: { type: "boolean" },
        resumeLive: { type: "boolean" },
      },
    },
  },
  {
    name: "studio_extend_budget",
    description: "Extend deliberate stop guard budgets and resume cleanly.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        addInterventions: { type: "integer", minimum: 1 },
        addMinutes: { type: "integer", minimum: 5 },
        resumeNote: { type: "string" },
      },
    },
  },
  {
    name: "studio_freeze_review",
    description:
      "Stop active loops cleanly and transition to the human Review / Playtest Gate.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" }, reason: { type: "string" } },
    },
  },
  {
    name: "studio_activity",
    description:
      "Report current work facts for one agent. Reuse its id. Omit messages, secrets and transcripts.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        id: { type: "string" },
        model: { type: "string" },
        role: { enum: ["worker", "thinking", "consolidator", "auditor"] },
        state: { enum: ["running", "blocked", "waiting", "finished"] },
        work: { type: "string", maxLength: 600 },
      },
      required: ["runId", "id", "model", "role", "state", "work"],
    },
  },
  {
    name: "studio_report",
    description:
      "Post a short plain-language progress report from the top-level Director thread into Studio's main conversation rightbar.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        text: { type: "string", maxLength: 2000 },
        headline: { type: "string", maxLength: 160 },
        author: { type: "string", enum: ["director", "user"] },
        kind: {
          type: "string",
          enum: ["report", "steer"],
          description: "Use 'steer' when logging a leadership coaching steer so the steers counter increments immediately.",
        },
        model: { type: "string" },
        threadId: { type: "string" },
        link: { type: "string" },
        position: { type: "integer" },
      },
      required: ["text"],
    },
  },
  {
    name: "studio_rewind",
    description: "Time-travel rewind a run to any saved checkpoint index.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        checkpointIndex: { type: "integer", minimum: 0 },
      },
      required: ["checkpointIndex"],
    },
  },
  {
    name: "studio_settle_run",
    description:
      "Settle (hide from active sidebar while keeping the saved run for analysis/reopening) or reopen a goal.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        settled: { type: "boolean", description: "Default true (settle). Set false to reopen." },
      },
      required: ["runId"],
    },
  },
  {
    name: "studio_critic_verdict",
    description:
      "Record an Independent Critic checkpoint verdict (PASS / REVISE / REJECT / PIVOT_RESET) with mandatory whole-artifact inspection, trajectory verification, proxy-gaming audit, and foundation-viability check. Automatically downgrades fake PASSes and trips the Pivot Circuit Breaker when patching stalls.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        stage: {
          type: "string",
          enum: ["core", "reliability", "polish"],
        },
        verdict: {
          type: "string",
          enum: ["PASS", "REVISE", "REJECT", "PIVOT_RESET"],
        },
        wholeArtifactInspected: { type: "boolean" },
        trajectoryVerified: { type: "boolean" },
        proxyGamingDetected: { type: "boolean" },
        foundationViable: { type: "boolean" },
        rubricAuditNote: { type: "string" },
        findings: { type: "array", items: { type: "string" } },
        targetedFix: { type: "string" },
        fastestNextCheck: { type: "string" },
        artifacts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              label: { type: "string" },
              kind: {
                type: "string",
                enum: ["image", "data", "trajectory", "diff", "file"],
              },
            },
            required: ["path"],
          },
        },
        model: { type: "string" },
        threadId: { type: "string" },
        link: { type: "string" },
      },
      required: [
        "verdict",
        "wholeArtifactInspected",
        "trajectoryVerified",
        "proxyGamingDetected",
        "foundationViable",
      ],
    },
  },
  {
    name: "studio_pivot",
    description:
      "Trigger a clean Foundation Pivot: archives current active/next tasks as benchmark history, records lessons learned, resets patch counters, and opens a clean-slate Stage 1 Core task.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        lessonsLearned: { type: "string" },
        freshHypothesis: { type: "string" },
        resetTaskTitle: { type: "string" },
        resetTaskCheck: { type: "string" },
        resume: { type: "boolean" },
      },
    },
  },
  {
    name: "studio_advance_stage",
    description:
      "Unlock the next sequential stage ('reliability' or 'polish') once earlier stage goal criteria are proven (or with Human Lead force: true).",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        stage: { type: "string", enum: ["reliability", "polish"] },
        reason: { type: "string" },
        force: { type: "boolean" },
      },
      required: ["stage"],
    },
  },
  {
    name: "studio_brief",
    description:
      "Generate crisp, stage-locked operating briefs for the Lead Builder and Independent Critic so every live session enforces Stage Gates, WIP=1, whole-artifact inspection, and zero polling.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" } },
    },
  },
  {
    name: "studio_delete_run",
    description: "Delete an old goal/run and its saved run file from Studio.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
      },
      required: ["runId"],
    },
  },
];

async function tryHttp(method, endpoint, body = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${API_BASE}${endpoint}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return { liveServer: true, data };
  } catch (err) {
    if (
      err.cause?.code === "ECONNREFUSED" ||
      /fetch failed/i.test(err.message)
    ) {
      return { liveServer: false, data: null };
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function createLocalEngine() {
  return new StudioEngine({ config, templates, runsDir: RUNS_DIR });
}

async function resolveTargetRunId(requestedRunId, expectedGate = null) {
  if (requestedRunId) return requestedRunId;
  const httpRes = await tryHttp("GET", "/api/runs");
  const runs = httpRes.liveServer
    ? httpRes.data.runs
    : createLocalEngine().listRuns();
  if (!runs.length)
    throw new Error("No Studio runs exist yet. Use studio_start to begin one.");
  if (expectedGate) {
    const waiting = runs.find(
      (r) => r.status === "waiting_human" && r.currentNode === expectedGate,
    );
    if (waiting) return waiting.id;
  }
  return runs[0].id;
}

export async function handleToolCall(name, args = {}) {
  if (name === "studio_status") {
    const httpList = await tryHttp("GET", "/api/runs");
    const runs = httpList.liveServer
      ? httpList.data.runs
      : createLocalEngine().listRuns();
    const targetId = args.runId || runs[0]?.id;
    const localEngine = httpList.liveServer ? null : createLocalEngine();
    const detailRes = targetId
      ? httpList.liveServer
        ? (await tryHttp("GET", `/api/runs/${encodeURIComponent(targetId)}`))
            .data
        : (() => {
            const run = localEngine.getRun(targetId);
            return run
              ? {
                  run,
                  criteriaSync: localEngine.checkCriteriaSync(run),
                  teamAlignment: localEngine.validateTeamAlignment(run),
                }
              : null;
          })()
      : null;
    const detail = detailRes?.run || null;
    const criteriaSync = detailRes?.criteriaSync || null;
    const teamAlignment = detailRes?.teamAlignment || null;
    return {
      uiUrl: API_BASE,
      serverRunning: httpList.liveServer,
      runsCount: runs.length,
      templates: Object.keys(templates),
      runs: runs.map((r) => ({
        id: r.id,
        templateId: r.templateId,
        title: r.title,
        status: r.status,
        currentNode: r.currentNode,
      })),
      activeRun: detail
        ? {
            id: detail.id,
            templateId: detail.templateId,
            title: detail.title,
            goal: detail.goal,
            status: detail.status,
            paused: detail.paused,
            latestReport: (detail.directorReports || [])[0] || null,
            reportsCount: (detail.directorReports || []).length,
            controlThreadLink: detail.context?.controlThreadLink || null,
            goalCriteria: (detail.traceability || [])
              .filter((t) => t.tier === "goal")
              .map((t) => ({
                id: t.id,
                title: t.title,
                phase: t.phase || null,
                status: t.status,
                rule: t.rule,
                check: t.check,
                falsifier: t.falsifier || "",
              })),
            milestoneCriteria: (detail.traceability || [])
              .filter((t) => t.tier !== "goal")
              .map((t) => ({
                id: t.id,
                title: t.title,
                phase: t.phase || null,
                status: t.status,
                rule: t.rule,
                check: t.check,
                falsifier: t.falsifier || "",
              })),
            criteriaSync,
            teamDefinition: detail.teamDefinition || null,
            teamMembers: detail.teamMembers || [],
            teamAlignment,
            stageProgress:
              detailRes?.stageProgress ||
              (localEngine ? localEngine.getStageProgress(detail) : null),
            latestCriticReview: (detail.criticReviews || []).at(-1) || null,
            patchesWithoutCoreProgress:
              detail.counters?.patchesWithoutCoreProgress || 0,
            pivotsCount: (detail.pivots || []).length,
            boundScheduleIds: detail.options?.boundScheduleIds || [],
            currentNode: detail.currentNode,
            openRisks: (detail.risks || []).filter(
              (r) => r.status !== "resolved",
            ).length,
            tasksWithoutCriteria: (detail.backlog || []).filter(
              (b) =>
                b.bucket !== "done" &&
                b.bucket !== "deferred" &&
                !(b.acceptanceCriteria || []).length,
            ).length,
            checkpoints: (detail.history || []).map((h) => ({
              index: h.index,
              label: h.label,
              node: h.currentNode,
            })),
          }
        : null,
    };
  }

  if (name === "studio_start") {
    const payload = {
      templateId: args.templateId || config.defaultTemplate || "focused-team",
      title: args.title,
      goal: args.goal,
      designQuestions: args.designQuestions,
      mode: args.mode === "live" ? "live" : "dry-run",
      profile: args.profile || config.defaultProfile || "lean",
      autoStart: true,
    };
    const httpRes = await tryHttp("POST", "/api/runs", payload);
    if (httpRes.liveServer)
      return {
        ok: true,
        uiUrl: API_BASE,
        runId: httpRes.data.run.id,
        status: httpRes.data.run.status,
      };
    const engine = createLocalEngine();
    const run = engine.createRun(payload);
    await engine.advance(run.id);
    return {
      ok: true,
      uiUrl: API_BASE,
      runId: run.id,
      status: run.status,
      currentNode: run.currentNode,
    };
  }

  if (
    [
      "studio_approve",
      "studio_revise",
      "studio_accept",
      "studio_feedback",
    ].includes(name)
  ) {
    const map = {
      studio_approve: { action: "approve", gate: "gate_design" },
      studio_revise: { action: "revise", gate: "gate_design" },
      studio_accept: { action: "accept", gate: "gate_review" },
      studio_feedback: { action: "feedback", gate: "gate_review" },
    };
    const { action, gate } = map[name];
    const runId = await resolveTargetRunId(args.runId, gate);
    const httpRes = await tryHttp(
      "POST",
      `/api/runs/${encodeURIComponent(runId)}/gate`,
      { action, notes: args.notes || "" },
    );
    if (httpRes.liveServer) return { ok: true, uiUrl: API_BASE, runId, action };
    const updated = await createLocalEngine().resolveHumanGate(runId, {
      action,
      notes: args.notes || "",
    });
    return {
      ok: true,
      uiUrl: API_BASE,
      runId: updated.id,
      status: updated.status,
      currentNode: updated.currentNode,
    };
  }

  if (name === "studio_pop_webhook_action") {
    const httpRes = await tryHttp("POST", "/api/webhook-queue/pop", {});
    return {
      ok: true,
      action: httpRes.liveServer
        ? httpRes.data.action
        : createLocalEngine().popWebhookAction(),
    };
  }

  if (name === "studio_delete_run") {
    if (!args.runId) throw new Error("runId is required to delete a goal.");
    const httpRes = await tryHttp(
      "DELETE",
      `/api/runs/${encodeURIComponent(args.runId)}`,
    );
    if (httpRes.liveServer) return { ok: true, uiUrl: API_BASE, ...httpRes.data };
    return { ok: true, uiUrl: API_BASE, ...createLocalEngine().deleteRun(args.runId) };
  }

  if (name === "studio_brief") {
    const targetRunId = await resolveTargetRunId(args.runId);
    const httpRes = await tryHttp(
      "GET",
      `/api/runs/${encodeURIComponent(targetRunId)}/brief`,
    );
    if (httpRes.liveServer)
      return { ok: true, uiUrl: API_BASE, ...httpRes.data };
    return {
      ok: true,
      uiUrl: API_BASE,
      ...createLocalEngine().generateTeamBrief(targetRunId),
    };
  }

  const runId = await resolveTargetRunId(args.runId);
  const routeMap = {
    studio_critic_verdict: {
      path: "critic-verdict",
      fn: (e) => e.recordCriticVerdict(runId, args),
    },
    studio_pivot: {
      path: "pivot",
      fn: (e) => e.pivotApproach(runId, args),
    },
    studio_advance_stage: {
      path: "stage",
      fn: (e) => e.advanceStage(runId, args),
    },
    studio_spawn_thinking: {
      path: "think",
      fn: (e) => e.spawnThinking(runId, args),
    },
    studio_hand_to_consolidator: {
      path: "consolidate",
      fn: (e) => e.handToConsolidator(runId, args),
    },
    studio_health_audit: {
      path: "health-audit",
      fn: (e) =>
        e.runHealthAudit(runId, { reason: args.reason || "MCP audit" }),
    },
    studio_record_health_audit: {
      path: "health-audit-result",
      fn: (e) => e.recordHealthAuditResult(runId, args),
    },
    studio_update_backlog: {
      path: "backlog",
      fn: (e) => e.updateBacklogItem(runId, args),
    },
    studio_update_risk: { path: "risks", fn: (e) => e.upsertRisk(runId, args) },
    studio_link_thread: {
      path: "link-thread",
      fn: (e) => e.linkDesignThread(runId, args),
    },
    studio_update_criteria: {
      path: "criteria",
      fn: (e) => e.updateCriteria(runId, args),
    },
    studio_ack_criteria: {
      path: "criteria-ack",
      fn: (e) => e.acknowledgeCriteria(runId, args),
    },
    studio_pause: {
      path: "pause",
      fn: (e) =>
        e.pauseTeam(runId, { reason: args.reason || "Paused via MCP" }),
    },
    studio_resume: {
      path: "resume",
      fn: (e) => e.resumeTeam(runId, { resumeNote: args.resumeNote || "" }),
    },
    studio_reconcile: {
      path: "reconcile",
      fn: (e) => e.reconcileTeam(runId, args),
    },
    studio_extend_budget: {
      path: "extend-budget",
      fn: (e) => e.extendStopBudget(runId, args),
    },
    studio_freeze_review: {
      path: "freeze-review",
      fn: (e) =>
        e.freezeForReview(runId, { reason: args.reason || "Frozen via MCP" }),
    },
    studio_activity: {
      path: "activity",
      fn: (e) => e.reportActivity(runId, args),
    },
    studio_report: {
      path: "report",
      fn: (e) => e.addDirectorReport(runId, args),
    },
    studio_settle_run: {
      path: "settle",
      fn: (e) => e.settleRun(runId, { settled: args.settled !== false }),
    },
    studio_rewind: {
      path: "rewind",
      fn: (e) => e.rewindRun(runId, Number(args.checkpointIndex)),
    },
  };

  const entry = routeMap[name];
  if (!entry) throw new Error(`Unknown tool: ${name}`);

  const httpRes = await tryHttp(
    "POST",
    `/api/runs/${encodeURIComponent(runId)}/${entry.path}`,
    args,
  );
  if (httpRes.liveServer)
    return { ok: true, uiUrl: API_BASE, runId, ...httpRes.data };
  const result = await entry.fn(createLocalEngine());
  return {
    ok: true,
    uiUrl: API_BASE,
    runId,
    status: result?.run?.status || result?.status || "ok",
  };
}

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function startStdioServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }
    const { id, method, params } = req;
    if (method === "notifications/initialized" || id === undefined) return;

    try {
      if (method === "initialize") {
        return writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "agent-team-studio", version: "1.0.0" },
          },
        });
      }
      if (method === "ping")
        return writeMessage({ jsonrpc: "2.0", id, result: {} });
      if (method === "tools/list")
        return writeMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      if (method === "tools/call") {
        const result = await handleToolCall(
          params?.name,
          params?.arguments || {},
        );
        return writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
          },
        });
      }
      return writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      if (method === "tools/call") {
        return writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: err.message }],
          },
        });
      }
      return writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: err.message },
      });
    }
  });
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) startStdioServer();
