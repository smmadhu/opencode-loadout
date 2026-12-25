import path from "node:path";

import type { PolicySet } from "./policy.ts";
import { redactText } from "./redact.ts";
import type {
  Diagnostic,
  DiagnosticLevel,
  DiagnosticSummary,
  LoadedLayer,
  McpServer,
  RuntimeInfo,
  Skill,
} from "./types.ts";

export function layerDiagnostics(layers: LoadedLayer[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const layer of layers) {
    if (layer.parseError) {
      out.push({
        level: "error",
        code: "config.parse",
        message: `Could not parse config: ${layer.parseError}`,
        path: layer.path,
      });
    }
  }
  return out;
}

/** Config-only checks for the merged MCP inventory. */
export function validateMcp(servers: McpServer[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const server of servers) {
    const push = (level: DiagnosticLevel, code: string, message: string) =>
      out.push({ level, code, message, entity: server.name, path: server.source.path });

    if (server.overridden.length > 0) {
      push(
        "info",
        "mcp.overridden",
        `MCP server "${server.name}" from ${server.source.path} overrides the definition in ${server.overridden
          .map((item) => item.path)
          .join(", ")}; a higher-precedence definition replaces the whole server object.`,
      );
    }
    if (server.disabled) {
      push("info", "mcp.disabled", `MCP server "${server.name}" is disabled (disabled: true) and stays unconnected.`);
    }

    checkEntries(out, server, "environment", server.environment);
    checkEntries(out, server, "headers", server.headers);
    checkEntries(out, server, "oauth", server.oauth.entries);
  }
  return out;
}

function checkEntries(
  out: Diagnostic[],
  server: McpServer,
  section: string,
  entries: McpServer["environment"],
): void {
  for (const entry of entries) {
    for (const name of entry.unsetRefs) {
      out.push({
        level: "warn",
        code: "mcp.env.unset",
        message: `MCP server "${server.name}": environment variable ${name} referenced by ${section}.${entry.key} is not set in this environment; it expands to an empty string.`,
        entity: server.name,
        path: server.source.path,
      });
    }
    if (entry.literal && entry.looksSensitive) {
      out.push({
        level: "warn",
        code: "mcp.secret.literal",
        message: `MCP server "${server.name}": ${section}.${entry.key} looks like a literal credential; use {env:NAME} so the secret stays out of config.`,
        entity: server.name,
        path: server.source.path,
      });
    }
  }
}

/** Policy validity and denied MCP servers / skills. */
export function policyDiagnostics(servers: McpServer[], skills: Skill[], policies: PolicySet): Diagnostic[] {
  const out: Diagnostic[] = [];

  for (const invalid of policies.invalid) {
    out.push({ level: "warn", code: "policy.invalid", message: invalid.message, path: invalid.source });
  }

  for (const server of servers) {
    if (server.policy?.effect !== "deny") continue;
    const source = server.policy.source ? ` from ${server.policy.source}` : "";
    out.push({
      level: "warn",
      code: "mcp.policy.denied",
      message: `MCP server "${server.name}" is blocked by policy: mcp.use resource "${server.policy.rule.resource}" → deny${source}.`,
      entity: server.name,
      path: server.policy.source ?? server.source.path,
    });
  }

  for (const skill of skills) {
    if (skill.policy?.effect !== "deny") continue;
    const source = skill.policy.source ? ` from ${skill.policy.source}` : "";
    out.push({
      level: "warn",
      code: "skill.policy.denied",
      message: `Skill "${skill.id}" is blocked by policy: skill.use resource "${skill.policy.rule.resource}" → deny${source}.`,
      entity: skill.id,
      path: skill.policy.source ?? skill.path,
    });
  }

  return out;
}

/**
 * Cross-checks between config/disk state and the running OpenCode service.
 * Returns nothing when runtime data is unavailable (offline runs stay quiet).
 */
export function runtimeDiagnostics(
  servers: McpServer[],
  skills: Skill[],
  runtime: RuntimeInfo,
  projectDir: string,
): Diagnostic[] {
  if (!runtime.available) return [];
  const out: Diagnostic[] = [];

  if (runtime.location && path.resolve(runtime.location) !== path.resolve(projectDir)) {
    out.push({
      level: "warn",
      code: "runtime.location.mismatch",
      message: `The running OpenCode service answered for ${runtime.location}, not ${projectDir}; live status may not match this project.`,
    });
    return out;
  }

  const runtimeServers = new Map(runtime.servers.map((server) => [server.name, server]));

  for (const server of servers) {
    const live = runtimeServers.get(server.name);
    if (!live) {
      if (!server.disabled && server.policy?.effect !== "deny") {
        out.push({
          level: "warn",
          code: "mcp.runtime.missing",
          message: `MCP server "${server.name}" is configured but the running OpenCode service does not report it for this location.`,
          entity: server.name,
          path: server.source.path,
        });
      }
      continue;
    }

    const push = (level: DiagnosticLevel, code: string, message: string) =>
      out.push({ level, code, message, entity: server.name, path: server.source.path });

    switch (live.status.status) {
      case "failed":
        push(
          "error",
          "mcp.runtime.failed",
          `MCP server "${server.name}" failed to connect: ${live.status.error ? redactText(live.status.error) : "no error message provided"}`,
        );
        break;
      case "needs_auth":
        push(
          "warn",
          "mcp.auth.needed",
          `MCP server "${server.name}" needs authentication. Run /mcps in OpenCode (or "opencode mcp auth ${server.name}") to sign in.`,
        );
        break;
      case "pending":
        push("info", "mcp.runtime.pending", `MCP server "${server.name}" is still connecting.`);
        break;
      case "disabled":
        if (!server.disabled) {
          push(
            "info",
            "mcp.runtime.disabled",
            `The running OpenCode service reports MCP server "${server.name}" as disabled/disconnected.`,
          );
        }
        break;
      default:
        // connected → no diagnostic
        break;
    }
  }

  if (!runtime.skillsLoaded) return out;

  const runtimeSkillIds = new Set(runtime.skills.map((skill) => skill.id));
  const diskSkillIds = new Set(skills.map((skill) => skill.id));

  for (const skill of skills) {
    if (runtimeSkillIds.has(skill.id) || skill.policy?.effect === "deny") continue;
    out.push({
      level: "warn",
      code: "skill.runtime.missing",
      message: `Skill "${skill.id}" (${skill.path}) was found on disk but is not reported by the running OpenCode service; it may be hidden, denied, or the service has not reloaded yet.`,
      entity: skill.id,
      path: skill.path,
    });
  }

  for (const live of runtime.skills) {
    const skillPath = live.path ?? "";
    if (diskSkillIds.has(live.id)) continue;
    // Built-in (`skill://...`), catalog and MCP skills are not stored under a source root.
    if (skillPath === "" || skillPath.includes("://")) continue;
    out.push({
      level: "warn",
      code: "skill.runtime.extra",
      message: `The running OpenCode service reports skill "${live.id}" from ${skillPath}, but the disk scan did not find it.`,
      entity: live.id,
      path: skillPath,
    });
  }

  const additional = runtime.skills.filter((skill) => !diskSkillIds.has(skill.id));
  if (additional.length > 0) {
    const shown = additional
      .slice(0, 8)
      .map((skill) => skill.id)
      .join(", ");
    const more = additional.length > 8 ? `, +${additional.length - 8} more` : "";
    out.push({
      level: "info",
      code: "skill.runtime.additional",
      message: `The running service also reports ${additional.length} skill(s) not stored on disk (built-in, catalog or MCP skills): ${shown}${more}.`,
    });
  }

  return out;
}

const LEVEL_RANK: Record<DiagnosticLevel, number> = { error: 0, warn: 1, info: 2 };

export function sortDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  return diagnostics
    .map((diagnostic, index) => ({ diagnostic, index }))
    .sort((a, b) => LEVEL_RANK[a.diagnostic.level] - LEVEL_RANK[b.diagnostic.level] || a.index - b.index)
    .map((item) => item.diagnostic);
}

export function summarizeDiagnostics(diagnostics: Diagnostic[]): DiagnosticSummary {
  const summary: DiagnosticSummary = { errors: 0, warnings: 0, info: 0 };
  for (const diagnostic of diagnostics) {
    if (diagnostic.level === "error") summary.errors += 1;
    else if (diagnostic.level === "warn") summary.warnings += 1;
    else summary.info += 1;
  }
  return summary;
}
