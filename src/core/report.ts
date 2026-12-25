import fs from "node:fs";
import path from "node:path";

import { buildAgentInventory } from "./agents.ts";
import { buildCommandInventory } from "./commands.ts";
import { discoverLayers } from "./config.ts";
import {
  layerDiagnostics,
  policyDiagnostics,
  runtimeDiagnostics,
  sortDiagnostics,
  summarizeDiagnostics,
  validateMcp,
} from "./doctor.ts";
import { buildMcpInventory } from "./mcp.ts";
import { resolvePaths, type PathInput } from "./paths.ts";
import { buildPluginInventory } from "./plugins.ts";
import { collectPolicies, policyDecision } from "./policy.ts";
import { canonicalDirectory, compareProjectReports, type ProjectReportInput } from "./projects.ts";
import { redactText } from "./redact.ts";
import { fetchRuntime, unavailableRuntime } from "./runtime.ts";
import { buildSkillInventory } from "./skills.ts";
import type { Report, RuntimeInfo } from "./types.ts";

export interface ReportOptions extends PathInput {
  /** Only inspect system + global configuration and skill sources. */
  globalOnly?: boolean;
  /** Live runtime data to attach; when omitted the report is static. */
  runtime?: RuntimeInfo;
  /** Override managed-preferences plist path (tests). */
  managedPlist?: string;
}

export type LoadReportOptions = ReportOptions & {
  /** Skip contacting the running OpenCode service. */
  offline?: boolean;
};

function sanitizeRuntime(runtime: RuntimeInfo): RuntimeInfo {
  if (!runtime.available) return runtime;
  return {
    ...runtime,
    servers: runtime.servers.map((server) => ({
      ...server,
      status: {
        status: server.status.status,
        ...(server.status.error ? { error: redactText(server.status.error) } : {}),
      },
    })),
    ...(runtime.plugins
      ? {
          plugins: runtime.plugins.map((plugin) => ({
            ...plugin,
            state: {
              ...plugin.state,
              ...(plugin.state.error ? { error: redactText(plugin.state.error) } : {}),
            },
          })),
        }
      : {}),
  };
}

const STATIC_RUNTIME_REASON = "live status not requested";
const EMPTY_CROSS_PROJECT = { global: { mcp: [], skills: [], agents: [] }, projects: [], duplicates: [] };

/** Synchronous, file-only build of one loadout report (no cross-project scan). */
function buildBaseReport(options: ReportOptions, runtime: RuntimeInfo): Report {
  const paths = resolvePaths(options);
  const layers = discoverLayers(paths, { globalOnly: options.globalOnly });

  const mcpInventory = buildMcpInventory(layers, paths.env);
  const skillInventory = buildSkillInventory(paths, layers, { globalOnly: options.globalOnly });
  const agentInventory = buildAgentInventory(paths, layers, { globalOnly: options.globalOnly });
  const pluginInventory = buildPluginInventory(
    paths,
    layers,
    runtime.pluginsLoaded ? (runtime.plugins ?? []) : undefined,
  );
  const commandInventory = buildCommandInventory(
    paths,
    layers,
    runtime.commandsLoaded ? (runtime.commands ?? []) : undefined,
  );

  const policies = collectPolicies(paths, options.managedPlist ? { managedPlist: options.managedPlist } : {});
  for (const server of mcpInventory.servers) {
    const decision = policyDecision(policies, "mcp.use", server.name);
    if (decision.statement) {
      server.policy = {
        effect: decision.effect,
        rule: {
          action: decision.statement.action,
          resource: decision.statement.resource,
          effect: decision.statement.effect,
        },
        ...(decision.source ? { source: decision.source } : {}),
      };
    }
  }
  for (const skill of skillInventory.skills) {
    const decision = policyDecision(policies, "skill.use", skill.id);
    if (decision.statement) {
      skill.policy = {
        effect: decision.effect,
        rule: {
          action: decision.statement.action,
          resource: decision.statement.resource,
          effect: decision.statement.effect,
        },
        ...(decision.source ? { source: decision.source } : {}),
      };
    }
    skill.hiddenFromModel = !skill.autoinvoke || skill.permission.effect === "deny" || decision.effect === "deny";
  }
  const diagnostics = sortDiagnostics([
    ...layerDiagnostics(layers),
    ...mcpInventory.diagnostics,
    ...skillInventory.diagnostics,
    ...agentInventory.diagnostics,
    ...pluginInventory.diagnostics,
    ...commandInventory.diagnostics,
    ...validateMcp(mcpInventory.servers),
    ...policyDiagnostics(mcpInventory.servers, skillInventory.skills, policies),
    ...runtimeDiagnostics(mcpInventory.servers, skillInventory.skills, runtime, paths.projectDir),
  ]);

  if (runtime.available) {
    const byName = new Map(runtime.servers.map((server) => [server.name, server.status]));
    for (const server of mcpInventory.servers) {
      const status = byName.get(server.name);
      if (status) {
        server.runtimeStatus = {
          status: status.status,
          error: status.error ? redactText(status.error) : undefined,
        };
      }
    }
  }

  return {
    projectDir: paths.projectDir,
    generatedAt: new Date().toISOString(),
    layers: layers.map((layer) => ({
      path: layer.path,
      scope: layer.scope,
      kind: layer.kind,
      order: layer.order,
      error: layer.parseError,
    })),
    mcp: mcpInventory.servers,
    skills: skillInventory.skills,
    agents: agentInventory.agents,
    plugins: pluginInventory.plugins,
    commands: commandInventory.commands,
    crossProject: EMPTY_CROSS_PROJECT,
    runtime,
    diagnostics,
    summary: summarizeDiagnostics(diagnostics),
  };
}

function existingProjectDirs(dirs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    try {
      if (!fs.statSync(resolved).isDirectory()) continue;
    } catch {
      continue;
    }
    const key = canonicalDirectory(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

/** Synchronous, file-only build of the full loadout report. */
export function buildReport(options: ReportOptions = {}): Report {
  const paths = resolvePaths(options);
  const runtime = sanitizeRuntime(
    options.runtime ?? unavailableRuntime(options.globalOnly ? "global view" : STATIC_RUNTIME_REASON),
  );
  const base = buildBaseReport(options, runtime);

  if (options.globalOnly) {
    base.crossProject = {
      global: {
        mcp: base.mcp.map((server) => server.name).sort(),
        skills: base.skills.map((skill) => skill.id).sort(),
        agents: base.agents.map((agent) => agent.id).sort(),
      },
      projects: [],
      duplicates: [],
    };
    return base;
  }

  const globalReport = buildBaseReport({ ...options, globalOnly: true }, unavailableRuntime("cross-project view"));
  const projectDirs = existingProjectDirs([
    paths.projectDir,
    ...(runtime.projects ?? []).map((project) => project.directory),
  ]);
  const inputs: ProjectReportInput[] = projectDirs.map((dir) => {
    const isCurrent = path.resolve(dir) === path.resolve(paths.projectDir);
    const info = runtime.projects?.find((project) => path.resolve(project.directory) === path.resolve(dir));
    const report = isCurrent
      ? base
      : buildBaseReport({ ...options, projectDir: dir }, unavailableRuntime("cross-project view"));
    return {
      directory: dir,
      name: info?.name,
      isCurrent,
      exists: true,
      report,
    };
  });
  base.crossProject = compareProjectReports(globalReport, inputs);
  return base;
}

/** Build the report and attach live runtime data when the service is reachable. */
export async function loadReport(options: LoadReportOptions = {}): Promise<Report> {
  const { offline, ...reportOptions } = options;
  const paths = resolvePaths(reportOptions);

  let runtime: RuntimeInfo;
  if (offline) runtime = unavailableRuntime("offline");
  else if (reportOptions.globalOnly) runtime = unavailableRuntime("global view");
  else runtime = await fetchRuntime({ paths });

  return buildReport({ ...reportOptions, runtime });
}
