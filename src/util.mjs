import crypto from "node:crypto";

/** Small helpers for the Lab part of Studio. Errors are the same StudioError the server already maps to HTTP. */

export const now = () => new Date().toISOString();
export const age = (at) => (at ? Date.now() - Date.parse(at) : Infinity);
export const uid = (prefix) => `${prefix}-${crypto.randomBytes(5).toString("hex")}`;
export const short = (commit) => (commit ? commit.slice(0, 7) : "no commit");
export const list = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]);

export function helpers(StudioError) {
  const fail = (message, status) => {
    throw new StudioError(message, status);
  };
  function text(value, name, { min = 1, max = 600 } = {}) {
    const out = typeof value === "string" ? value.trim() : "";
    if (out.length < min) fail(min > 1 ? `${name} needs at least ${min} characters` : `${name} is required`);
    if (out.length > max) fail(`${name} is ${out.length} characters. Keep it under ${max}.`);
    return out;
  }
  const maybe = (value, name, max) => (value == null || value === "" ? "" : text(value, name, { max }));
  const oneOf = (value, options, name) =>
    options.includes(value) ? value : fail(`${name} must be one of: ${options.join(", ")}`);
  return { fail, text, maybe, oneOf };
}
