import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const TRYCLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

export function findCloudflared(rootDir) {
  const candidates = [
    process.env.CLOUDFLARED_PATH,
    rootDir && path.join(rootDir, "bin", "cloudflared.exe"),
    rootDir && path.join(rootDir, "bin", "cloudflared"),
    process.env.LOCALAPPDATA &&
      path.join(
        process.env.LOCALAPPDATA,
        "Microsoft",
        "WinGet",
        "Links",
        "cloudflared.exe",
      ),
    "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
    "C:\\Program Files\\cloudflared\\cloudflared.exe",
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return "cloudflared";
}

export function ensureAccessToken(envLocalPath, env = process.env) {
  if (env.STUDIO_ACCESS_TOKEN?.trim()) return env.STUDIO_ACCESS_TOKEN.trim();
  const token = crypto.randomBytes(24).toString("base64url");
  env.STUDIO_ACCESS_TOKEN = token;
  if (envLocalPath) {
    let existing = "";
    try {
      if (fs.existsSync(envLocalPath))
        existing = fs.readFileSync(envLocalPath, "utf8");
    } catch {}
    if (!/^STUDIO_ACCESS_TOKEN=/m.test(existing)) {
      const prefix =
        existing && !existing.endsWith("\n") ? existing + "\n" : existing;
      fs.writeFileSync(
        envLocalPath,
        `${prefix}STUDIO_ACCESS_TOKEN=${token}\n`,
        "utf8",
      );
    }
  }
  return token;
}

export class TunnelManager {
  constructor({ rootDir, envLocalPath, port, onChange = () => {} }) {
    this.rootDir = rootDir;
    this.envLocalPath = envLocalPath;
    this.port = port;
    this.onChange = onChange;
    this.proc = null;
    this.state = {
      enabled: false,
      status: "stopped", // stopped | starting | running | error
      publicUrl: null,
      hostname: null,
      startedAt: null,
      error: null,
    };
  }

  getStatus({ includeMagic = false, token = null } = {}) {
    const out = {
      ...this.state,
      tokenConfigured: Boolean(token),
    };
    if (includeMagic && this.state.publicUrl && token) {
      out.magicUrl = `${this.state.publicUrl}/?token=${encodeURIComponent(token)}`;
    }
    return out;
  }

  async start(port = this.port) {
    if (this.proc && (this.state.status === "starting" || this.state.status === "running")) {
      return this.getStatus();
    }
    this.port = port;
    const token = ensureAccessToken(this.envLocalPath);
    const bin = findCloudflared(this.rootDir);

    this.state = {
      enabled: true,
      status: "starting",
      publicUrl: null,
      hostname: null,
      startedAt: new Date().toISOString(),
      error: null,
    };
    this.onChange(this.getStatus());

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (ok, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (ok) resolve(val);
        else reject(val);
      };

      const child = spawn(
        bin,
        ["tunnel", "--url", `http://127.0.0.1:${port}`, "--no-autoupdate"],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      this.proc = child;

      const onOutput = (chunk) => {
        const text = chunk.toString("utf8");
        const match = text.match(TRYCLOUDFLARE_RE);
        if (match && !this.state.publicUrl) {
          const publicUrl = match[0];
          const hostname = new URL(publicUrl).host;
          this.state = {
            ...this.state,
            status: "running",
            publicUrl,
            hostname,
            error: null,
          };
          this.onChange(this.getStatus());
          done(true, this.getStatus({ includeMagic: true, token }));
        }
      };

      child.stdout.on("data", onOutput);
      child.stderr.on("data", onOutput);

      child.on("error", (err) => {
        const msg =
          err.code === "ENOENT"
            ? "cloudflared is not installed. Run: winget install Cloudflare.cloudflared"
            : err.message;
        this.proc = null;
        this.state = {
          enabled: false,
          status: "error",
          publicUrl: null,
          hostname: null,
          startedAt: null,
          error: msg,
        };
        this.onChange(this.getStatus());
        done(false, new Error(msg));
      });

      child.on("close", (code) => {
        if (this.proc === child) this.proc = null;
        if (this.state.enabled) {
          this.state = {
            enabled: false,
            status: code === 0 ? "stopped" : "error",
            publicUrl: null,
            hostname: null,
            startedAt: null,
            error:
              code === 0
                ? null
                : `cloudflared exited with code ${code}`,
          };
          this.onChange(this.getStatus());
        }
        done(false, new Error(this.state.error || "cloudflared stopped before returning a URL"));
      });

      const timeout = setTimeout(() => {
        if (!this.state.publicUrl) {
          this.stop();
          done(false, new Error("Timed out waiting for Cloudflare Tunnel URL"));
        }
      }, 25000);
      timeout.unref?.();
    });
  }

  stop() {
    const child = this.proc;
    this.proc = null;
    this.state = {
      enabled: false,
      status: "stopped",
      publicUrl: null,
      hostname: null,
      startedAt: null,
      error: null,
    };
    if (child) {
      try {
        child.kill();
      } catch {}
    }
    this.onChange(this.getStatus());
    return this.getStatus();
  }
}
