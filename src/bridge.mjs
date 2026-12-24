import { spawn } from "node:child_process";

const KEYS = ["T3_ACP_MCP_CALL", "T3_ACP_MCP_NODE", "T3_ACP_MCP_ENDPOINT", "T3_ACP_MCP_AUTHORIZATION"];

export const hasBridge = (env = process.env) => KEYS.every((key) => Boolean(env[key]));

/** Windows pipes mangle non-ASCII bytes, so escape them. */
export const toAsciiJson = (value) =>
  JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );

/** Calls one T3 Code tool through the bridge that T3 gives to processes it starts. */
export function callT3(tool, args, env = process.env, timeoutMs = 60_000) {
  if (!hasBridge(env)) return Promise.reject(new Error("T3 bridge is not available"));
  if (!/^[a-z0-9_]+$/.test(tool)) return Promise.reject(new Error("Bad tool name"));
  return new Promise((resolve, reject) => {
    const child = spawn(env.T3_ACP_MCP_CALL, [tool, "-"], { env, shell: true, windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`${tool} exited ${code}: ${(err || out).slice(0, 300)}`));
      try {
        const parsed = JSON.parse(out.trim() || "{}");
        if (parsed.isError) return reject(new Error(`${tool}: ${JSON.stringify(parsed).slice(0, 300)}`));
        resolve(parsed.structuredContent ?? parsed);
      } catch {
        reject(new Error(`${tool} returned unreadable output`));
      }
    });
    child.stdin.end(toAsciiJson(args));
  });
}
