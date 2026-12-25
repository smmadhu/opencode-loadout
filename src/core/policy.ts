import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { discoverLayers } from "./config.ts";
import { isPlainObject } from "./jsonc.ts";
import type { ResolvedPaths } from "./paths.ts";
import type { LoadedLayer } from "./types.ts";

/**
 * OpenCode policy awareness (mcp.use / skill.use).
 *
 * Precedence follows the documented policy table (broader configuration wins,
 * the opposite of ordinary settings):
 *   1. macOS managed preferences (ai.opencode.managed.plist)
 *   2. system opencode.json(c)
 *   3. Console workspace (not available from local files; live runtime only)
 *   4. global opencode.json(c)
 *   5. project direct opencode.json(c), outer directories beat inner ones
 *   6. project .opencode/opencode.json(c), outer directories beat inner ones
 *
 * Within one file, statements keep written order (last matching wins);
 * `policies` comes after legacy `experimental.policies`, and legacy
 * `integration.use` resources prefixed with `mcp:` / `skill:` are converted
 * to `mcp.use` / `skill.use`.
 */
export type PolicyEffect = "allow" | "deny";

export interface PolicyStatement {
  action: string;
  resource: string;
  effect: PolicyEffect;
}

export interface PolicyGroup {
  source: string;
  statements: PolicyStatement[];
}

export interface InvalidPolicy {
  source: string;
  message: string;
}

export interface PolicySet {
  /** Ordered from highest authority to lowest. */
  groups: PolicyGroup[];
  invalid: InvalidPolicy[];
}

export interface PolicyDecision {
  effect: PolicyEffect;
  statement?: PolicyStatement;
  source?: string;
}

export interface PolicyOptions {
  /** Override managed-preferences plist path (tests). */
  managedPlist?: string;
}

const PREFERENCE_METADATA = new Set([
  "PayloadDisplayName",
  "PayloadIdentifier",
  "PayloadType",
  "PayloadUUID",
  "PayloadVersion",
  "_manualProfile",
]);

const LEGACY_PREFIXES: Record<string, string> = {
  mcp: "mcp.use",
  skill: "skill.use",
  plugin: "plugin.use",
};

/** Whole-value wildcard match: `*` matches zero or more chars, `?` matches one. */
export function policyWildcardMatch(pattern: string, value: string): boolean {
  const source = pattern
    .split("")
    .map((char) => {
      if (char === "*") return ".*";
      if (char === "?") return ".";
      return char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`).test(value);
}

export function statementsFromConfig(
  data: Record<string, unknown>,
  source: string,
): { statements: PolicyStatement[]; invalid: InvalidPolicy[] } {
  const statements: PolicyStatement[] = [];
  const invalid: InvalidPolicy[] = [];

  const rawLists: Array<{ label: string; list: unknown[] }> = [];
  const experimental = data.experimental;
  if (isPlainObject(experimental) && Array.isArray(experimental.policies)) {
    rawLists.push({ label: "experimental.policies", list: experimental.policies });
  }
  if (Array.isArray(data.policies)) {
    rawLists.push({ label: "policies", list: data.policies });
  }

  for (const { label, list } of rawLists) {
    list.forEach((raw, index) => {
      const where = `${label}[${index}]`;
      if (!isPlainObject(raw)) {
        invalid.push({ source, message: `Invalid policy statement ${where}: expected an object.` });
        return;
      }
      const { action, resource, effect } = raw;
      if (typeof action !== "string" || typeof resource !== "string" || (effect !== "allow" && effect !== "deny")) {
        invalid.push({
          source,
          message: `Invalid policy statement ${where}: expected { action, resource, effect: "allow" | "deny" }.`,
        });
        return;
      }

      let normalizedAction = action;
      let normalizedResource = resource;
      if (action === "integration.use") {
        const separator = resource.indexOf(":");
        if (separator !== -1) {
          const mapped = LEGACY_PREFIXES[resource.slice(0, separator)];
          if (mapped) {
            normalizedAction = mapped;
            normalizedResource = resource.slice(separator + 1);
          }
        }
      }

      statements.push({ action: normalizedAction, resource: normalizedResource, effect });
    });
  }

  return { statements, invalid };
}

function readManagedPreferences(file: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }

  let jsonText = raw.trim();
  if (!jsonText.startsWith("{")) {
    if (process.platform !== "darwin") return undefined;
    try {
      jsonText = execFileSync("plutil", ["-convert", "json", "-o", "-", file], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return undefined;
    }
  }

  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (!isPlainObject(parsed)) return undefined;
    const stripped: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!PREFERENCE_METADATA.has(key)) stripped[key] = value;
    }
    return stripped;
  } catch {
    return undefined;
  }
}

function managedPreferencesCandidates(env: NodeJS.ProcessEnv): string[] {
  const user = env.USER || env.LOGNAME;
  const candidates: string[] = [];
  if (user) candidates.push(path.join("/Library/Managed Preferences", user, "ai.opencode.managed.plist"));
  candidates.push("/Library/Managed Preferences/ai.opencode.managed.plist");
  return candidates;
}

function pushLayerGroup(
  groups: PolicyGroup[],
  invalid: InvalidPolicy[],
  layer: LoadedLayer,
): void {
  if (!layer.data) return;
  const parsed = statementsFromConfig(layer.data, layer.path);
  invalid.push(...parsed.invalid);
  if (parsed.statements.length > 0) groups.push({ source: layer.path, statements: parsed.statements });
}

function projectPolicyGroups(
  layers: LoadedLayer[],
  kind: "project-direct" | "project-dotopencode",
  groups: PolicyGroup[],
  invalid: InvalidPolicy[],
): void {
  const byDir = new Map<string, LoadedLayer[]>();
  const dirs: string[] = [];
  for (const layer of layers) {
    if (layer.kind !== kind) continue;
    const dir = path.dirname(layer.path);
    if (!byDir.has(dir)) {
      byDir.set(dir, []);
      dirs.push(dir);
    }
    byDir.get(dir)!.push(layer);
  }
  // Layers arrive root → leaf (outer → inner); outer directories outrank inner ones.
  for (const dir of dirs) {
    const files = [...byDir.get(dir)!].reverse(); // jsonc before json within a directory
    for (const layer of files) pushLayerGroup(groups, invalid, layer);
  }
}

export function collectPolicies(paths: ResolvedPaths, options: PolicyOptions = {}): PolicySet {
  const groups: PolicyGroup[] = [];
  const invalid: InvalidPolicy[] = [];

  // 1. Managed preferences.
  const managedCandidates = options.managedPlist
    ? [options.managedPlist]
    : process.platform === "darwin"
      ? managedPreferencesCandidates(paths.env)
      : [];
  for (const candidate of managedCandidates) {
    if (!fs.existsSync(candidate)) continue;
    const data = readManagedPreferences(candidate);
    if (!data) continue;
    const parsed = statementsFromConfig(data, candidate);
    invalid.push(...parsed.invalid);
    if (parsed.statements.length > 0) groups.push({ source: candidate, statements: parsed.statements });
    break; // user-specific profile replaces machine-wide
  }

  const layers = discoverLayers(paths);

  // 2. System config files.
  for (const layer of layers.filter((item) => item.scope === "system").reverse()) {
    pushLayerGroup(groups, invalid, layer);
  }

  // 4. Global config files.
  for (const layer of layers.filter((item) => item.scope === "global").reverse()) {
    pushLayerGroup(groups, invalid, layer);
  }

  // 5. Project direct files, outer → inner.
  projectPolicyGroups(layers, "project-direct", groups, invalid);

  // 6. Project .opencode files, outer → inner.
  projectPolicyGroups(layers, "project-dotopencode", groups, invalid);

  return { groups, invalid };
}

export function policyDecision(set: PolicySet, action: string, resource: string): PolicyDecision {
  for (const group of set.groups) {
    let matched: PolicyStatement | undefined;
    for (const statement of group.statements) {
      if (statement.action === action && policyWildcardMatch(statement.resource, resource)) matched = statement;
    }
    if (matched) return { effect: matched.effect, statement: matched, source: group.source };
  }
  return { effect: "allow" };
}
