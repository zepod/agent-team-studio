import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioEngine } from "./engine.mjs";
import { getOrchestratorStatus } from "./orchestrator-adapter.mjs";
import { TunnelManager, ensureAccessToken } from "./tunnel.mjs";
import {
  loadTemplates,
  resolveTemplate,
  buildTeamSpecs,
} from "./templates.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT, "public");
const RUNS_DIR = path.join(ROOT, "runs");
const TEMPLATES_DIR = path.join(ROOT, "templates");
const DEFAULT_CONFIG_PATH = path.join(ROOT, "config", "workspace.json");
const LOCAL_CONFIG_PATH = path.join(ROOT, "config", "workspace.local.json");
const ENV_LOCAL_PATH = path.join(ROOT, ".env.local");

function loadEnvLocal() {
  if (!fs.existsSync(ENV_LOCAL_PATH)) return;
  for (const line of fs.readFileSync(ENV_LOCAL_PATH, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (k && !process.env[k]) process.env[k] = v;
  }
}
loadEnvLocal();

export function loadWorkspaceConfig(configPath = null) {
  const target =
    configPath ||
    process.env.STUDIO_CONFIG ||
    (fs.existsSync(LOCAL_CONFIG_PATH)
      ? LOCAL_CONFIG_PATH
      : DEFAULT_CONFIG_PATH);
  return JSON.parse(fs.readFileSync(target, "utf8"));
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    req.setEncoding("utf8");
    let raw = "";
    req.on("data", (chunk) => {
      if (raw.length <= 2_000_000) raw += chunk;
      if (raw.length > 2_000_000) reject(new Error("Request body too large"));
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function sessionDigest(token) {
  return crypto
    .createHmac("sha256", String(token))
    .update("agent-team-studio-session-v1")
    .digest("base64url");
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(
      part.slice(idx + 1).trim(),
    );
  }
  return out;
}

function renderLoginPage(errorMsg = "") {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>Sign in · Agent Team Studio</title>
    <style>
      *{box-sizing:border-box}
      body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:20px;background:#101317;color:#ebeff5;font:15px/1.5 "Segoe UI",system-ui,sans-serif}
      main{width:min(380px,100%);background:#15191f;border:1px solid #2a3039;border-radius:14px;padding:24px;box-shadow:0 12px 36px #0006}
      h1{margin:0 0 6px;font-size:19px}
      p{margin:0 0 16px;color:#a2acbb;font-size:13.5px}
      input,button{width:100%;font:inherit;border-radius:8px;padding:11px 12px;border:1px solid #343d49}
      input{background:#1c222b;color:#ebeff5;margin-bottom:12px}
      button{background:#78e1be;color:#08251c;border:0;font-weight:650;cursor:pointer}
      button:hover{background:#a0efd5}
      .err{color:#ff9799;font-size:13px;margin:0 0 12px}
    </style>
  </head>
  <body>
    <main>
      <h1>Agent Team Studio</h1>
      <p>Enter your access token to open the dashboard on this device.</p>
      ${errorMsg ? `<p class="err">${errorMsg}</p>` : ""}
      <form id="f">
        <input type="password" name="token" placeholder="Access token" autocomplete="current-password" required autofocus />
        <button type="submit">Sign in</button>
      </form>
      <p id="msg" class="err" hidden></p>
    </main>
    <script>
      document.getElementById("f").onsubmit = async (e) => {
        e.preventDefault();
        const token = e.target.token.value.trim();
        const msg = document.getElementById("msg");
        msg.hidden = true;
        const r = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token }),
        });
        if (r.ok) return location.replace("/");
        const d = await r.json().catch(() => ({}));
        msg.textContent = d.error || "Invalid token";
        msg.hidden = false;
      };
    </script>
  </body>
</html>`;
}

export function createServer({
  port = Number(process.env.PORT || 4321),
  host = process.env.HOST || "127.0.0.1",
  runsDir = RUNS_DIR,
  templatesDir = TEMPLATES_DIR,
  configPath = null,
  accessToken = null,
  allowedHosts = null,
  envLocalPath = ENV_LOCAL_PATH,
} = {}) {
  const config = loadWorkspaceConfig(configPath);
  const templates = loadTemplates(templatesDir);
  const engine = new StudioEngine({ config, templates, runsDir });
  const sseClients = new Set();
  const getToken = () =>
    (accessToken ?? process.env.STUDIO_ACCESS_TOKEN ?? "").trim();

  function broadcast(eventName, payload) {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(chunk);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const tunnel = new TunnelManager({
    rootDir: ROOT,
    envLocalPath,
    port,
    onChange: (st) => broadcast("remote:update", st),
  });

  const getRemoteStatus = (isLocal) => {
    const token = getToken();
    const staticUrl = (process.env.STUDIO_PUBLIC_URL || "").trim().replace(/\/+$/, "");
    if (staticUrl && tunnel.state.status !== "running") {
      return {
        enabled: true,
        status: "running",
        permanent: true,
        publicUrl: staticUrl,
        hostname: new URL(staticUrl).host,
        tokenConfigured: Boolean(token),
        ...(isLocal && token
          ? { magicUrl: `${staticUrl}/?token=${encodeURIComponent(token)}` }
          : {}),
        error: null,
      };
    }
    return tunnel.getStatus({ includeMagic: isLocal, token });
  };

  function isHostAllowed(authority, actualPort) {
    if (!authority) return { ok: false, isLocal: false };
    const localHosts = [
      `localhost:${actualPort}`,
      `127.0.0.1:${actualPort}`,
    ];
    if (localHosts.includes(authority)) return { ok: true, isLocal: true };
    const envAllowed = (
      allowedHosts ??
      (process.env.STUDIO_ALLOWED_HOSTS || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    );
    const activeTunnelHost = tunnel.state.hostname;
    const hostNoPort = authority.replace(/:\d+$/, "").toLowerCase();
    const matched =
      (activeTunnelHost && authority.toLowerCase() === activeTunnelHost.toLowerCase()) ||
      envAllowed.some((pattern) => {
        const p = pattern.toLowerCase();
        if (p.startsWith("*.")) return hostNoPort.endsWith(p.slice(1));
        return authority.toLowerCase() === p || hostNoPort === p;
      });
    return { ok: matched, isLocal: false };
  }

  function isAuthenticated(req) {
    const token = getToken();
    if (!token) return false;
    const auth = String(req.headers.authorization || "");
    if (auth.startsWith("Bearer ") && safeEqual(auth.slice(7).trim(), token)) {
      return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.studio_session && safeEqual(cookies.studio_session, sessionDigest(token))) {
      return true;
    }
    return false;
  }

  function setSessionCookie(req, res, token) {
    const isHttps =
      req.headers["x-forwarded-proto"] === "https" ||
      req.headers.origin?.startsWith("https://");
    const cookie = [
      `studio_session=${encodeURIComponent(sessionDigest(token))}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      "Max-Age=2592000",
      isHttps ? "Secure" : "",
    ]
      .filter(Boolean)
      .join("; ");
    res.setHeader("Set-Cookie", cookie);
  }

  engine.on("run:update", (summary) => broadcast("run:update", summary));
  engine.on("event", (ev) => broadcast("event", ev));
  engine.on("sleep:update", (st) => broadcast("sleep:update", st));

  let watchTimer = null;
  const watcher = fs.watch(runsDir, (_ev, filename) => {
    if (!filename || !filename.endsWith(".json") || filename.startsWith("."))
      return;
    clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      try {
        const full = path.join(runsDir, filename);
        if (!fs.existsSync(full)) {
          const id = filename.slice(0, -5);
          if (engine.runs.delete(id)) broadcast("run:update", { id, deleted: true });
          return;
        }
        const diskRun = JSON.parse(fs.readFileSync(full, "utf8"));
        if (!diskRun?.id) return;
        const memRun = engine.getRun(diskRun.id);
        if (
          !memRun ||
          (diskRun.updatedAt && diskRun.updatedAt > memRun.updatedAt)
        ) {
          engine.runs.set(diskRun.id, diskRun);
          broadcast("run:update", engine.summarizeRun(diskRun));
        }
      } catch {
        // ignore partial writes
      }
    }, 120);
  });
  watcher.unref?.();

  const server = http.createServer(async (req, res) => {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    );
    res.setHeader("Referrer-Policy", "no-referrer");
    const authority = req.headers.host;
    const actualPort = server.address().port;
    const hostCheck = isHostAllowed(authority, actualPort);
    const allowedOrigins = [`http://${authority}`, `https://${authority}`];
    if (
      !hostCheck.ok ||
      (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) ||
      (req.method === "POST" &&
        !req.headers["content-type"]?.startsWith("application/json"))
    ) {
      return sendJson(res, 403, { error: "Forbidden host or content type" });
    }
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return sendJson(res, 400, { error: "Invalid URL" });
    }
    const pathname = url.pathname;

    // Remote requests always require STUDIO_ACCESS_TOKEN (fail closed).
    if (!hostCheck.isLocal) {
      const token = getToken();
      if (!token) {
        return sendJson(res, 403, {
          error: "Remote access disabled (STUDIO_ACCESS_TOKEN not set)",
        });
      }
      if (req.method === "GET" && pathname === "/" && url.searchParams.has("token")) {
        const provided = url.searchParams.get("token") || "";
        if (safeEqual(provided, token)) {
          setSessionCookie(req, res, token);
          res.writeHead(302, { Location: "/", "Cache-Control": "no-store" });
          return res.end();
        }
        res.writeHead(401, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        return res.end(renderLoginPage("Invalid access token."));
      }
      if (req.method === "POST" && pathname === "/api/auth/login") {
        const body = await readBody(req);
        if (!safeEqual(body.token, token)) {
          return sendJson(res, 401, { error: "Invalid access token" });
        }
        setSessionCookie(req, res, token);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && pathname === "/api/auth/logout") {
        res.setHeader(
          "Set-Cookie",
          "studio_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
        );
        return sendJson(res, 200, { ok: true });
      }
      if (!isAuthenticated(req)) {
        if (pathname.startsWith("/api/")) {
          return sendJson(res, 401, { error: "Authentication required" });
        }
        res.writeHead(401, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        return res.end(renderLoginPage());
      }
    }

    try {
      if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (req.method === "GET" && pathname === "/api/config") {
        const teamSpecsByTemplate = {};
        for (const [tid, tpl] of Object.entries(templates)) {
          teamSpecsByTemplate[tid] = {};
          for (const pid of Object.keys(config.profiles || { lean: {} })) {
            teamSpecsByTemplate[tid][pid] = buildTeamSpecs(config, tpl, pid);
          }
        }
        const defTpl = resolveTemplate(
          templates,
          config.defaultTemplate,
          "focused-team",
        );
        return sendJson(res, 200, {
          config: {
            profiles: config.profiles,
            defaultProfile: config.defaultProfile,
          },
          templates,
          defaultTemplate: defTpl.id,
          teamSpecsByTemplate,
          orchestrator: getOrchestratorStatus(),
          sleepWhenDone: engine.getSleepWhenDone(),
          remote: getRemoteStatus(hostCheck.isLocal),
          workspaceLock: engine.workspaceLock.status(),
        });
      }

      if (req.method === "GET" && pathname === "/api/runs") {
        return sendJson(res, 200, { runs: engine.listRuns() });
      }

      if (req.method === "GET" && pathname === "/api/remote") {
        return sendJson(res, 200, {
          remote: getRemoteStatus(hostCheck.isLocal),
        });
      }

      if (req.method === "POST" && pathname === "/api/remote") {
        if (!hostCheck.isLocal) {
          return sendJson(res, 403, {
            error: "Tunnel controls are available from localhost only.",
          });
        }
        const body = await readBody(req);
        if (body.enabled) {
          const token = ensureAccessToken(envLocalPath);
          const remote = await tunnel.start(actualPort);
          return sendJson(res, 200, {
            ok: true,
            remote: tunnel.getStatus({ includeMagic: true, token }),
            started: remote,
          });
        }
        return sendJson(res, 200, {
          ok: true,
          remote: tunnel.stop(),
        });
      }

      if (req.method === "GET" && pathname === "/api/sleep-when-done") {
        return sendJson(res, 200, { sleepWhenDone: engine.getSleepWhenDone() });
      }

      if (req.method === "POST" && pathname === "/api/sleep-when-done") {
        const body = await readBody(req);
        return sendJson(res, 200, {
          ok: true,
          sleepWhenDone: engine.setSleepWhenDone({ armed: Boolean(body.armed) }),
        });
      }

      if (req.method === "POST" && pathname === "/api/webhook-queue/pop") {
        return sendJson(res, 200, {
          ok: true,
          action: engine.popWebhookAction(),
        });
      }

      if (req.method === "POST" && pathname === "/api/runs/demo") {
        const body = await readBody(req);
        const run = engine.createDemoRun(
          body.templateId || config.defaultTemplate || "focused-team",
        );
        return sendJson(res, 201, { run });
      }

      if (req.method === "POST" && pathname === "/api/runs/import-live") {
        const body = await readBody(req);
        const run = engine.importLiveRun(body);
        return sendJson(res, 201, { run });
      }

      if (req.method === "POST" && pathname === "/api/runs") {
        const body = await readBody(req);
        const mode = body.mode === "live" ? "live" : "dry-run";
        if (mode === "live" && !getOrchestratorStatus().available) {
          return sendJson(res, 400, {
            error:
              "Live mode requires an active orchestrator MCP bridge. Use Preview mode to run locally with zero API keys.",
          });
        }
        const run = engine.createRun({
          title: body.title,
          goal: body.goal,
          designQuestions: body.designQuestions,
          templateId: body.templateId || config.defaultTemplate || "focused-team",
          mode,
          profile: body.profile || config.defaultProfile || "lean",
          options: body.options || {},
        });
        if (body.autoStart !== false) {
          engine.advance(run.id).catch(() => {});
        }
        return sendJson(res, 201, { run });
      }

      const runMatch = pathname.match(/^\/api\/runs\/([^/]+)(?:\/([^/]+))?$/);
      if (runMatch) {
        const runId = decodeURIComponent(runMatch[1]);
        const sub = runMatch[2] || null;
        const run = engine.getRun(runId);
        if (!run)
          return sendJson(res, 404, { error: `Run not found: ${runId}` });

        if (req.method === "GET" && !sub) {
          return sendJson(res, 200, {
            run,
            stageProgress: engine.getStageProgress(run),
            criteriaSync: engine.checkCriteriaSync(run),
            teamAlignment: engine.validateTeamAlignment(run),
            userAction: engine.getUserActionState(run),
            stopGuard: engine.getStopGuardMetrics(run),
            workspaceLock: engine.workspaceLock.status(),
          });
        }

        if (req.method === "GET" && sub === "brief") {
          return sendJson(res, 200, engine.generateTeamBrief(runId));
        }

        if (req.method === "GET" && sub === "artifact") {
          const requested = url.searchParams.get("path") || "";
          const safePath = engine.resolveSafeArtifactPath(run, requested);
          if (!safePath) {
            return sendJson(res, 404, {
              error: "Artifact not found or outside allowed workspace paths",
            });
          }
          const ext = path.extname(safePath).toLowerCase();
          res.writeHead(200, {
            "Content-Type": MIME[ext] || "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          fs.createReadStream(safePath).pipe(res);
          return;
        }

        if (req.method === "POST" && sub === "critic-verdict") {
          const body = await readBody(req);
          const out = await engine.recordCriticVerdict(runId, body);
          return sendJson(res, 200, { ok: true, ...out });
        }

        if (req.method === "POST" && sub === "pivot") {
          const body = await readBody(req);
          const out = await engine.pivotApproach(runId, body);
          return sendJson(res, 200, { ok: true, ...out });
        }

        if (req.method === "POST" && sub === "stage") {
          const body = await readBody(req);
          const out = engine.advanceStage(runId, body);
          return sendJson(res, 200, { ok: true, ...out });
        }

        if (req.method === "DELETE" && !sub) {
          return sendJson(res, 200, { ok: true, ...engine.deleteRun(runId) });
        }

        if (req.method === "POST" && sub === "settle") {
          const body = await readBody(req);
          return sendJson(
            res,
            200,
            engine.settleRun(runId, { settled: body.settled !== false }),
          );
        }

        if (req.method === "POST" && sub === "start") {
          if (run.paused) engine.resumeTeam(runId, {}).catch(() => {});
          else engine.advance(runId).catch(() => {});
          return sendJson(res, 202, { ok: true, run: engine.getRun(runId) });
        }

        if (req.method === "POST" && sub === "pause") {
          const body = await readBody(req);
          const out = await engine.pauseTeam(runId, {
            reason: body.reason || "Paused from Studio UI",
            interruptLive: body.interruptLive !== false,
          });
          return sendJson(res, 200, {
            ok: true,
            ...out,
            stopGuard: engine.getStopGuardMetrics(out.run),
          });
        }

        if (req.method === "POST" && sub === "resume") {
          const body = await readBody(req);
          const out = await engine.resumeTeam(runId, {
            resumeNote: body.resumeNote || "",
            resumeLive: body.resumeLive !== false,
          });
          return sendJson(res, 200, {
            ok: true,
            ...out,
            stopGuard: engine.getStopGuardMetrics(out.run),
          });
        }

        if (req.method === "POST" && sub === "reconcile") {
          const body = await readBody(req);
          const out = await engine.reconcileTeam(runId, {
            teamDefinition: body.teamDefinition || null,
            teamMembers: Array.isArray(body.teamMembers)
              ? body.teamMembers
              : null,
            pruneDisallowedSchedules: Boolean(body.pruneDisallowedSchedules),
            resumeLive: body.resumeLive !== false,
          });
          return sendJson(res, 200, {
            ok: true,
            ...out,
            stopGuard: engine.getStopGuardMetrics(out.run),
          });
        }

        if (req.method === "POST" && sub === "extend-budget") {
          const body = await readBody(req);
          const out = await engine.extendStopBudget(runId, {
            addInterventions: Number(body.addInterventions ?? 10),
            addMinutes: Number(body.addMinutes ?? 60),
            resumeNote: body.resumeNote || "",
          });
          return sendJson(res, 200, {
            ok: true,
            ...out,
            stopGuard: engine.getStopGuardMetrics(out.run),
          });
        }

        if (req.method === "POST" && sub === "freeze-review") {
          const body = await readBody(req);
          const out = await engine.freezeForReview(runId, {
            reason: body.reason || "Frozen for human review & alignment",
          });
          return sendJson(res, 200, {
            ok: true,
            ...out,
            stopGuard: engine.getStopGuardMetrics(out.run),
          });
        }

        if (req.method === "POST" && sub === "gate") {
          const body = await readBody(req);
          if (run.paused || run.status !== "waiting_human")
            return sendJson(res, 409, { error: "No active approval gate" });
          engine
            .resolveHumanGate(runId, {
              action: body.action,
              notes: body.notes || "",
              editedContract: body.editedContract || null,
            })
            .catch(() => {});
          return sendJson(res, 202, { ok: true, run: engine.getRun(runId) });
        }

        if (req.method === "POST" && sub === "rewind") {
          const body = await readBody(req);
          return sendJson(res, 200, {
            ok: true,
            run: engine.rewindRun(runId, Number(body.checkpointIndex)),
          });
        }

        if (req.method === "POST" && sub === "link-thread") {
          const body = await readBody(req);
          return sendJson(res, 200, {
            ok: true,
            run: engine.linkDesignThread(runId, body),
          });
        }

        if (req.method === "POST" && sub === "criteria") {
          const body = await readBody(req);
          const out = await engine.updateCriteria(runId, body);
          return sendJson(res, 200, { ok: true, ...out });
        }

        if (req.method === "POST" && sub === "criteria-ack") {
          const body = await readBody(req);
          const out = engine.acknowledgeCriteria(runId, body);
          return sendJson(res, 200, { ok: true, ...out });
        }

        if (req.method === "POST" && sub === "think") {
          const body = await readBody(req);
          const out = await engine.spawnThinking(runId, body);
          return sendJson(res, 201, { ok: true, ...out });
        }

        if (req.method === "POST" && sub === "consolidate") {
          const body = await readBody(req);
          const out = await engine.handToConsolidator(runId, body);
          return sendJson(res, 200, { ok: true, ...out });
        }

        if (req.method === "POST" && sub === "backlog") {
          const body = await readBody(req);
          return sendJson(res, 200, {
            ok: true,
            run: engine.updateBacklogItem(runId, body),
          });
        }

        if (req.method === "POST" && sub === "task-criterion") {
          const body = await readBody(req);
          return sendJson(res, 200, {
            ok: true,
            run: engine.updateTaskCriterion(runId, body),
          });
        }

        if (req.method === "POST" && sub === "risks") {
          const body = await readBody(req);
          return sendJson(res, 200, {
            ok: true,
            run: engine.upsertRisk(runId, body),
          });
        }

        if (req.method === "POST" && sub === "risk-session") {
          const body = await readBody(req);
          const out = await engine.spawnRiskSession(runId, body);
          return sendJson(res, out.existing ? 200 : 201, { ok: true, ...out });
        }

        if (req.method === "POST" && sub === "health-audit") {
          const body = await readBody(req);
          engine
            .runHealthAudit(runId, {
              reason: body.reason || "Manual audit triggered from Studio UI",
              forceNotify: Boolean(body.forceNotify),
            })
            .catch(() => {});
          return sendJson(res, 202, { ok: true, run: engine.getRun(runId) });
        }

        if (req.method === "POST" && sub === "health-audit-result") {
          const body = await readBody(req);
          const out = await engine.recordHealthAuditResult(runId, body);
          return sendJson(res, 200, { ok: true, ...out });
        }

        if (req.method === "POST" && sub === "activity") {
          return sendJson(
            res,
            200,
            engine.reportActivity(runId, await readBody(req)),
          );
        }
        if (req.method === "POST" && sub === "report") {
          return sendJson(
            res,
            200,
            engine.addDirectorReport(runId, await readBody(req)),
          );
        }
        if (req.method === "POST" && (sub === "sync-reports" || sub === "summarize")) {
          const out = await engine.syncDirectorReports(runId);
          return sendJson(res, 200, { ok: true, ...out });
        }
      }

      if (req.method === "GET") {
        const rel =
          pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const filePath = path.resolve(PUBLIC_DIR, rel);
        if (
          !filePath.startsWith(PUBLIC_DIR + path.sep) ||
          !fs.existsSync(filePath) ||
          fs.statSync(filePath).isDirectory()
        ) {
          return sendJson(res, 404, { error: "Not found" });
        }
        const ext = path.extname(filePath);
        res.writeHead(200, {
          "Content-Type": MIME[ext] || "application/octet-stream",
          "Cache-Control": "no-store",
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      sendJson(res, 405, { error: "Method not allowed" });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  server.on("close", () => {
    tunnel.stop();
    watcher.close();
    clearTimeout(watchTimer);
  });
  return { server, engine, tunnel, port, host };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server, port, host } = createServer();
  server.listen(port, host, () => {
    console.log(`Agent Team Studio listening at http://${host}:${port}`);
    const orch = getOrchestratorStatus();
    console.log(
      orch.available
        ? `Live Orchestrator Bridge: CONNECTED`
        : `Live Orchestrator Bridge: Preview mode ready (no API keys needed; launch from a T3 Code terminal for live mode)`,
    );
  });
}
