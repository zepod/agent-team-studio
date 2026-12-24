import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ENV_FILE, ROOT, VERSION, loadConfig, loadEnv, loadRecipes } from "./config.mjs";
import { DRAFTS, Studio, StudioError } from "./studio.mjs";
import { TunnelManager, ensureAccessToken } from "./tunnel.mjs";
import { brief, detail, summary } from "./views.mjs";

const PUBLIC_DIR = path.join(ROOT, "public");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
};
const PLAIN = new Set([".txt", ".log", ".csv", ".md", ".diff", ".patch", ".yml", ".yaml"]);

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new StudioError("Request body too large", 413));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      try {
        const body = raw ? JSON.parse(raw) : {};
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("expected an object");
        resolve(body);
      } catch (error) {
        reject(new StudioError(`Invalid JSON: ${error.message}`));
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
    try {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {}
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
      main{width:min(380px,100%);background:#15191f;border:1px solid #2a3039;border-radius:10px;padding:24px}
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
        <input type="password" name="token" aria-label="Access token" autocomplete="current-password" required autofocus />
        <button type="submit">Sign in</button>
      </form>
      <p id="msg" class="err" hidden></p>
    </main>
    <script src="/login.js" defer></script>
  </body>
</html>`;
}

/** POST /api/runs/:id/:action. The same table serves the dashboard and the MCP tools. */
const ACTIONS = {
  next: (s, id, b) => s.checkIn(id, b),
  outcomes: (s, id, b, actor) => s.outcomes(id, b, actor),
  task: (s, id, b) => s.task(id, b),
  submit: (s, id, b) => s.submit(id, b),
  packet: (s, id, b) => s.packet(id, b),
  verdict: (s, id, b) => s.verdict(id, b),
  ask: (s, id, b) => s.ask(id, b),
  answer: (s, id, b, actor) => s.answer(id, b, actor),
  report: (s, id, b) => s.report(id, b),
  risk: (s, id, b) => s.risk(id, b),
  pause: (s, id, b, actor) => s.pause(id, b, actor),
  "outbox-done": (s, id, b) => s.ackOutbox(id, b),
  // Lab mode
  note: (s, id, b) => s.note(id, b),
  checkpoint: (s, id, b) => s.labCheckpoint(id, b),
  compare: (s, id, b) => s.compare(id, b),
  milestone: (s, id, b) => s.milestone(id, b),
  review: (s, id, b) => s.review(id, b),
  // The rest refuse anything that did not come from the dashboard.
  resume: (s, id, b, actor) => s.resume(id, b, actor),
  tell: (s, id, b, actor) => s.tell(id, b, actor),
  explore: (s, id, b, actor) => s.explore(id, b, actor),
  dispute: (s, id, b, actor) => s.dispute(id, b, actor),
  "fresh-start": (s, id, b, actor) => s.freshStart(id, b, actor),
  "replace-builder": (s, id, b, actor) => s.replaceBuilder(id, b, actor),
  retry: (s, id, b, actor) => s.retryOutbox(id, b, actor),
  settle: (s, id, b, actor) => s.settle(id, b, actor),
  delete: (s, id, b, actor) => s.remove(id, actor),
  seen: (s, id, b, actor) => s.seen(id, b, actor),
  "lab-record": (s, id, b, actor) => s.labRecord(id, b, actor),
  "lab-promise": (s, id, b, actor) => s.labPromise(id, b, actor),
  "lab-retire": (s, id, b, actor) => s.labRetire(id, b, actor),
  "lab-heldout": (s, id, b, actor) => s.labHeldOut(id, b, actor),
  "lab-lens-drop": (s, id, b, actor) => s.labDropLens(id, b, actor),
  "lab-close": (s, id, b, actor) => s.labClose(id, b, actor),
};

function suspendPc() {
  if (process.platform !== "win32") return;
  spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)",
    ],
    { detached: true, stdio: "ignore", windowsHide: true },
  ).unref();
}

export function createServer({
  port = Number(process.env.PORT || 4321),
  host = process.env.HOST || "127.0.0.1",
  runsDir = process.env.STUDIO_RUNS || path.join(ROOT, "runs"),
  config = loadConfig(),
  recipes = loadRecipes(),
  env = process.env,
  envFile = ENV_FILE,
  studioOptions = {},
} = {}) {
  const studio = new Studio({ config, recipes, runsDir, env, ...studioOptions });
  studio.suspend = suspendPc;
  const clients = new Set();
  const token = () => (env.STUDIO_ACCESS_TOKEN || "").trim();

  function broadcast(name, payload) {
    for (const res of clients) res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
  }
  studio.on("run", (change) => broadcast("run", change));
  studio.on("sleep", (state) => broadcast("sleep", state));
  const heartbeat = setInterval(() => broadcast("beat", {}), 25_000);
  heartbeat.unref();

  const tunnel = new TunnelManager({
    rootDir: ROOT,
    envLocalPath: envFile,
    port,
    onChange: (state) => broadcast("remote", state),
  });

  function remoteStatus(local) {
    const url = (env.STUDIO_PUBLIC_URL || "").trim().replace(/\/+$/, "");
    if (url && tunnel.state.status !== "running")
      return {
        status: "running",
        permanent: true,
        publicUrl: url,
        ...(local && token() && { magicUrl: `${url}/?token=${encodeURIComponent(token())}` }),
      };
    return tunnel.getStatus({ includeMagic: local, token: token() });
  }

  /**
   * Local means this machine, judged by the socket. The Host header alone proves nothing,
   * and a reverse proxy on this machine makes remote visitors look like loopback.
   */
  function isLocal(req) {
    const peer = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    const loopback = peer === "::1" || peer.startsWith("127.");
    const proxied = ["x-forwarded-for", "x-forwarded-host", "forwarded", "x-real-ip", "cf-connecting-ip"].some((h) => req.headers[h]);
    const name = (req.headers.host || "").toLowerCase();
    const actual = server.address()?.port;
    return loopback && !proxied && [`localhost:${actual}`, `127.0.0.1:${actual}`].includes(name);
  }

  function hostAllowed(req) {
    if (isLocal(req)) return true;
    const authority = (req.headers.host || "").toLowerCase();
    const name = authority.replace(/:\d+$/, "");
    const allowed = (env.STUDIO_ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (tunnel.state.hostname) allowed.push(tunnel.state.hostname.toLowerCase());
    return allowed.some((h) => (h.startsWith("*.") ? name.endsWith(h.slice(1)) : h === authority || h === name));
  }

  function signedIn(req) {
    const secret = token();
    if (!secret) return false;
    const bearer = String(req.headers.authorization || "");
    if (bearer.startsWith("Bearer ") && tokenMatches(req, bearer.slice(7).trim())) return true;
    return safeEqual(parseCookies(req.headers.cookie).studio_session, sessionDigest(secret));
  }

  function openSession(req, res) {
    const https = req.headers["x-forwarded-proto"] === "https" || req.headers.origin?.startsWith("https://");
    res.setHeader(
      "Set-Cookie",
      `studio_session=${sessionDigest(token())}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${https ? "; Secure" : ""}`,
    );
  }

  /** Counted per address, so one noisy device does not lock the lead out. */
  const failures = new Map();
  function tokenMatches(req, given) {
    // Anyone can write the forwarded address, so the real connection has its own, higher limit.
    const socket = `socket ${req.socket.remoteAddress}`;
    const limits = [[`from ${req.headers["cf-connecting-ip"] || socket}`, 10], [socket, 60]];
    const recent = (key) => (failures.get(key) || []).filter((at) => Date.now() - at < 60_000);
    if (limits.some(([key, max]) => recent(key).length >= max)) throw new StudioError("Too many attempts. Wait a minute.", 429);
    if (safeEqual(given, token())) return true;
    for (const key of failures.keys()) if (!recent(key).length) failures.delete(key);
    for (const [key] of limits) failures.set(key, [...recent(key), Date.now()]);
    return false;
  }

  const page = (res, status, message) => {
    res.writeHead(status, { "Content-Type": MIME[".html"], "Cache-Control": "no-store" });
    res.end(renderLoginPage(message));
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const authority = req.headers.host;
      const origin = req.headers.origin;
      const sameOrigin = origin === `http://${authority}` || origin === `https://${authority}`;
      if (!hostAllowed(req) || (origin && !sameOrigin)) throw new StudioError("Forbidden host", 403);
      if (!["GET", "POST"].includes(req.method)) throw new StudioError("Method not allowed", 405);
      if (req.method === "POST" && !req.headers["content-type"]?.startsWith("application/json"))
        throw new StudioError("Send application/json", 415);
      const url = new URL(req.url, "http://studio");
      const route = `${req.method} ${url.pathname}`;
      const local = isLocal(req);

      if (!local) {
        if (!token()) throw new StudioError("Remote access is off: STUDIO_ACCESS_TOKEN is not set", 403);
        if (route === "GET /" && url.searchParams.has("token")) {
          if (!tokenMatches(req, url.searchParams.get("token"))) return page(res, 401, "That access token is not valid.");
          openSession(req, res);
          res.writeHead(302, { Location: "/", "Cache-Control": "no-store" });
          return res.end();
        }
        if (route === "POST /api/auth/login") {
          if (!tokenMatches(req, (await readBody(req)).token)) throw new StudioError("That access token is not valid.", 401);
          openSession(req, res);
          return sendJson(res, 200, { ok: true });
        }
        if (!signedIn(req) && url.pathname !== "/login.js") {
          if (url.pathname.startsWith("/api/")) throw new StudioError("Sign in first", 401);
          return page(res, 401);
        }
      }

      /**
       * The dashboard is the lead. Browsers attach Origin to its requests and pages cannot fake it.
       * Agents reach this port without one. A program on this PC could still forge the header, so
       * this stops agents taking a wrong turn, not one set on deceiving you.
       */
      const site = req.headers["sec-fetch-site"];
      const actor = sameOrigin && (!site || site === "same-origin") ? "human" : "agent";
      const body = req.method === "POST" ? await readBody(req) : {};

      if (route === "GET /api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
        res.write("event: hello\ndata: {}\n\n");
        clients.add(res);
        req.on("close", () => clients.delete(res));
        return;
      }
      if (route === "GET /api/config")
        return sendJson(res, 200, {
          app: "agent-team-studio",
          version: VERSION,
          workspace: config.name,
          repoPath: config.repoPath,
          checkCommand: config.checkCommand,
          environmentId: config.environmentId,
          builder: config.builder?.model || "",
          critic: config.critic?.model || "",
          reviewers: (config.reviewers || []).map((m) => m.model),
          labCommand: config.labCommand || "",
          recipes: Object.values(recipes),
          route: studio.route(),
          sleep: studio.sleep,
          remote: remoteStatus(false),
          local,
          problems: studio.problems,
        });
      if (route === "GET /api/runs")
        return sendJson(res, 200, {
          runs: [...studio.runs.values()].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || "")).map((r) => summary(studio, r)),
        });
      if (route === "POST /api/runs") return sendJson(res, 201, studio.start(body, actor));
      if (route === "POST /api/outbox/claim") return sendJson(res, 200, studio.claimOutbox(body));
      if (route === "GET /api/drafts") return sendJson(res, 200, { drafts: studio.drafts() });
      if (route === "POST /api/drafts") return sendJson(res, 201, studio.guard(DRAFTS, () => studio.draft(body, actor)));
      if (route === "POST /api/drafts/fill") return sendJson(res, 200, studio.guard(DRAFTS, () => studio.fillDraft(body)));
      if (route === "POST /api/drafts/close") return sendJson(res, 200, studio.guard(DRAFTS, () => studio.closeDraft(body, actor)));
      if (route === "POST /api/drafts/retry") return sendJson(res, 200, studio.guard(DRAFTS, () => studio.retryDraft(body, actor)));
      if (route === "POST /api/sleep") return sendJson(res, 200, studio.setSleep(body, actor));
      if (route === "POST /api/remote") {
        if (!local || actor !== "human") throw new StudioError("Change remote access on the PC that runs Studio.", 403);
        if (body.show) return sendJson(res, 200, remoteStatus(true));
        if (body.enabled) {
          ensureAccessToken(envFile, env);
          await tunnel.start(server.address().port);
        } else tunnel.stop();
        return sendJson(res, 200, remoteStatus(true));
      }

      const match = url.pathname.match(/^\/api\/runs\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/);
      if (match) {
        const [, id, action, file] = match.map((part) => part && decodeURIComponent(part));
        if (req.method === "GET") {
          const run = studio.get(id);
          if (!action) return sendJson(res, 200, detail(studio, run, actor));
          if (action === "notebook" && run.lab) {
            res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store" });
            return res.end(studio.notebook(run));
          }
          if (action === "brief") return sendJson(res, 200, brief(studio, run));
          if (action === "evidence" && file) return sendEvidence(res, run, file);
          throw new StudioError("Not found", 404);
        }
        const act = Object.hasOwn(ACTIONS, action || "") && ACTIONS[action];
        if (!act) throw new StudioError("Not found", 404);
        return sendJson(res, 200, await studio.guard(id, () => act(studio, id, body, actor)));
      }

      if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
        const target = path.resolve(PUBLIC_DIR, "." + (url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname)));
        if (target.startsWith(PUBLIC_DIR + path.sep) && fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
          res.writeHead(200, { "Content-Type": MIME[path.extname(target)] || "application/octet-stream", "Cache-Control": "no-cache" });
          return fs.createReadStream(target).pipe(res);
        }
      }
      throw new StudioError("Not found", 404);
    } catch (error) {
      const status = error.status || (error instanceof URIError ? 400 : 500);
      if (status === 500) console.error(error);
      if (!res.headersSent) sendJson(res, status, { error: error.message });
      else res.end();
    }
  });

  /** Evidence is written by agents, so a browser must never run it as part of the dashboard. */
  function sendEvidence(res, run, name) {
    const known = [...(run.submissions || []).flatMap((s) => s.artifacts), ...(run.lab ? studio.labArtifacts(run) : [])].find((a) => a.file === name);
    const file = known && path.join(studio.dir(run), "evidence", known.file);
    if (!file || !fs.existsSync(file)) throw new StudioError("No such evidence", 404);
    const ext = path.extname(name);
    res.writeHead(200, {
      "Content-Type": PLAIN.has(ext) ? "text/plain; charset=utf-8" : MIME[ext] || "application/octet-stream",
      "Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'self'",
      "Content-Disposition": `inline; filename="${known.name.replace(/[^\w. -]/g, "_")}"`,
      "Cache-Control": "private, max-age=31536000, immutable",
    });
    fs.createReadStream(file).pipe(res);
  }

  server.on("close", () => {
    clearInterval(heartbeat);
    tunnel.stop();
    studio.close();
  });
  return { server, studio, tunnel, port, host };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadEnv();
  const { server, studio, port, host } = createServer();
  // One failed background step must not stop every team.
  process.on("unhandledRejection", (error) => console.error("Studio hit an unexpected error:", error));
  server.on("error", (error) => {
    console.error(error.code === "EADDRINUSE" ? `Port ${port} is already in use. Studio may already be running.` : error);
    process.exit(1);
  });
  server.listen(port, host, () => {
    const route = { bridge: "directly", webhook: "through the webhook", none: "not connected: agents check in by themselves" }[studio.route()];
    console.log(`Agent Team Studio ${VERSION} at http://127.0.0.1:${port}. T3 Code: ${route}.`);
  });
}
