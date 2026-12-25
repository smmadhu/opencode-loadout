import { envRefs, isOnlyEnvRefs } from "./config.ts";
import { isPlainObject } from "./jsonc.ts";
import { SENSITIVE_KEY } from "./redact.ts";
import type { SensitiveEntry } from "./types.ts";

/**
 * Turns a map of environment variables / HTTP headers / OAuth settings into
 * display-safe entries: `{env:NAME}` references stay visible (plus whether
 * the variable is set), literal values are masked.
 */

export interface BuildSensitiveOptions {
  env: NodeJS.ProcessEnv;
}

export function buildSensitiveEntries(
  value: unknown,
  options: BuildSensitiveOptions,
): SensitiveEntry[] {
  if (!isPlainObject(value)) return [];
  return Object.entries(value).map(([key, raw]) => buildSensitiveEntry(key, raw, options));
}

export function buildSensitiveEntry(
  key: string,
  raw: unknown,
  options: BuildSensitiveOptions,
): SensitiveEntry {
  const text = typeof raw === "string" ? raw : raw === undefined ? "" : JSON.stringify(raw);
  const refs = envRefs(text);
  const onlyRefs = typeof raw === "string" ? isOnlyEnvRefs(text) : false;
  const unsetRefs = refs.filter((name) => options.env[name] === undefined);
  const literal = !onlyRefs;

  return {
    key,
    display: onlyRefs ? text : maskDisplay(text, refs, literal),
    refs,
    unsetRefs,
    literal,
    looksSensitive: literal && SENSITIVE_KEY.test(key),
  };
}

/**
 * Keep `{env:NAME}` placeholders and hide everything else. Literal values
 * collapse to `***`; mixed values become `***` plus the references they use.
 */
function maskDisplay(text: string, refs: string[], literal: boolean): string {
  if (!literal) return text;
  if (refs.length === 0) return text === "" ? "" : "***";
  return `*** (+ ${refs.map((name) => `{env:${name}}`).join(" ")})`;
}

/** Recursively mask literal strings inside an arbitrary JSON-ish value. */
export function maskDeep(value: unknown): unknown {
  if (typeof value === "string") {
    return isOnlyEnvRefs(value) ? value : value === "" ? "" : "***";
  }
  if (Array.isArray(value)) return value.map(maskDeep);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) out[key] = maskDeep(inner);
    return out;
  }
  return value;
}
