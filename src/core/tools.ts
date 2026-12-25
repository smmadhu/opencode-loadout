import { discoverLayers } from "./config.ts";
import { isPlainObject } from "./jsonc.ts";
import { resolvePaths, type ResolvedPaths } from "./paths.ts";
import { collectPolicies, policyWildcardMatch, type PolicySet } from "./policy.ts";
import type { LoadedLayer, PolicyMatch } from "./types.ts";

/**
 * Per-tool permission/policy evaluation for MCP tools.
 *
 * OpenCode's effective tool name for an MCP tool is `<namespace>_<tool>`
 * (namespace is the normalized server name). `tool.use` rules use the
 * resource shape `<tool>:<input>`; for display we evaluate the tool side of
 * the pattern against the effective name (accepting both `server_*` and
 * `server_*:*` styles, and legacy `permission` maps).
 */

export type ToolPermissionEffect = "allow" | "ask" | "deny";
export type ToolAccessStatus = "allow" | "ask" | "deny" | "policy deny";

export interface ToolRule {
  resource: string;
  effect: ToolPermissionEffect;
  source: string;
}

export interface ToolAccess {
  effectiveName: string;
  status: ToolAccessStatus;
  permission: {
    effect: ToolPermissionEffect;
    rule?: { resource: string; effect: ToolPermissionEffect; source: string };
  };
  policy?: PolicyMatch;
  /** Matching `mcp.use` policy for the server, when one matched. */
  serverPolicy?: PolicyMatch;
}

export function mcpToolNamespace(serverName: string): string {
  return serverName.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** Effective tool name as OpenCode exposes it to the model (`server_tool`). */
export function effectiveMcpToolName(serverName: string, toolName: string): string {
  return `${mcpToolNamespace(serverName)}_${toolName}`;
}

function toolPattern(resource: string): string {
  const separator = resource.indexOf(":");
  return separator === -1 ? resource : resource.slice(0, separator);
}

function matchesTool(resource: string, effectiveName: string): boolean {
  const pattern = toolPattern(resource);
  if (policyWildcardMatch(pattern, effectiveName)) return true;
  return policyWildcardMatch(resource, `${effectiveName}:*`);
}

function readPermissionRules(layer: LoadedLayer): ToolRule[] {
  const rules: ToolRule[] = [];
  if (!layer.data) return rules;

  const permissions = layer.data.permissions;
  if (Array.isArray(permissions)) {
    for (const item of permissions) {
      if (!isPlainObject(item)) continue;
      if (item.action !== "tool.use" && item.action !== "tool") continue;
      if (typeof item.resource !== "string") continue;
      if (item.effect !== "allow" && item.effect !== "ask" && item.effect !== "deny") continue;
      rules.push({ resource: item.resource, effect: item.effect, source: layer.path });
    }
  }

  // Legacy V1-style map: permission: { "server_*": "allow" | "ask" | "deny" }.
  const legacy = layer.data.permission;
  if (isPlainObject(legacy)) {
    for (const [key, value] of Object.entries(legacy)) {
      if (value === "allow" || value === "ask" || value === "deny") {
        rules.push({ resource: key, effect: value, source: layer.path });
        continue;
      }
      // V1 nested shape: permission: { "server_*": { "*": "allow" } }.
      if (isPlainObject(value)) {
        for (const [inputPattern, nested] of Object.entries(value)) {
          if (nested !== "allow" && nested !== "ask" && nested !== "deny") continue;
          rules.push({ resource: `${key}:${inputPattern}`, effect: nested, source: layer.path });
        }
      }
    }
  }
  return rules;
}

/** All tool permission rules in merge order (low → high precedence). */
export function collectToolRules(layers: readonly LoadedLayer[]): ToolRule[] {
  const rules: ToolRule[] = [];
  for (const layer of layers) rules.push(...readPermissionRules(layer));
  return rules;
}

function evaluateToolPolicy(policies: PolicySet, effectiveName: string): PolicyMatch | undefined {
  const candidates = [`${effectiveName}:*`, effectiveName];
  for (const group of policies.groups) {
    let matched: { action: string; resource: string; effect: "allow" | "deny" } | undefined;
    for (const statement of group.statements) {
      if (statement.action !== "tool.use") continue;
      if (!candidates.some((candidate) => policyWildcardMatch(statement.resource, candidate))) continue;
      matched = statement;
    }
    if (matched) {
      return {
        effect: matched.effect,
        rule: { action: matched.action, resource: matched.resource, effect: matched.effect },
        ...(group.source ? { source: group.source } : {}),
      };
    }
  }
  return undefined;
}

function evaluateServerPolicy(policies: PolicySet, serverName: string): PolicyMatch | undefined {
  for (const group of policies.groups) {
    let matched: { action: string; resource: string; effect: "allow" | "deny" } | undefined;
    for (const statement of group.statements) {
      if (statement.action !== "mcp.use") continue;
      if (!policyWildcardMatch(statement.resource, serverName)) continue;
      matched = statement;
    }
    if (matched) {
      return {
        effect: matched.effect,
        rule: { action: matched.action, resource: matched.resource, effect: matched.effect },
        ...(group.source ? { source: group.source } : {}),
      };
    }
  }
  return undefined;
}

export function evaluateToolAccess(
  serverName: string,
  toolName: string,
  layers: readonly LoadedLayer[],
  policies: PolicySet,
): ToolAccess {
  const effectiveName = effectiveMcpToolName(serverName, toolName);
  const rules = collectToolRules(layers);

  let matchedRule: ToolRule | undefined;
  for (const rule of rules) {
    if (matchesTool(rule.resource, effectiveName)) matchedRule = rule;
  }

  const permission: ToolAccess["permission"] = {
    effect: matchedRule?.effect ?? "allow",
    ...(matchedRule
      ? { rule: { resource: matchedRule.resource, effect: matchedRule.effect, source: matchedRule.source } }
      : {}),
  };

  const policy = evaluateToolPolicy(policies, effectiveName);
  const serverPolicy = evaluateServerPolicy(policies, serverName);

  let status: ToolAccessStatus = permission.effect;
  if (policy?.effect === "deny" || serverPolicy?.effect === "deny") status = "policy deny";

  return {
    effectiveName,
    status,
    permission,
    ...(policy ? { policy } : {}),
    ...(serverPolicy ? { serverPolicy } : {}),
  };
}

export interface ToolAccessOptions {
  projectDir?: string;
  homeDir?: string;
  configDir?: string;
  systemConfigDir?: string;
  env?: NodeJS.ProcessEnv;
  managedPlist?: string;
}

function resolvePathsCompat(options: ToolAccessOptions): ResolvedPaths {
  return resolvePaths(options);
}

function discoverLayersCompat(paths: ResolvedPaths): LoadedLayer[] {
  return discoverLayers(paths);
}

function collectPoliciesCompat(paths: ResolvedPaths, managedPlist?: string): PolicySet {
  return collectPolicies(paths, managedPlist ? { managedPlist } : {});
}

/** Build a resolver reading the current config layers and policies once. */
export function buildToolAccessResolver(
  options: ToolAccessOptions = {},
): (serverName: string, toolName: string) => ToolAccess {
  const paths = resolvePathsCompat(options);
  const layers = discoverLayersCompat(paths);
  const policies = collectPoliciesCompat(paths, options.managedPlist);
  const cache = new Map<string, ToolAccess>();

  return (serverName, toolName) => {
    const key = `${serverName}\u0000${toolName}`;
    let access = cache.get(key);
    if (!access) {
      access = evaluateToolAccess(serverName, toolName, layers, policies);
      cache.set(key, access);
    }
    return access;
  };
}
