import fs from "node:fs";
import path from "node:path";

import type {
  CrossProjectView,
  DefinitionLocation,
  DuplicateEntry,
  DuplicateLocation,
  ProjectAddition,
  ProjectOverview,
  ProjectOverride,
  Report,
  RuntimeProject,
  Scope,
} from "./types.ts";

/** Existing realpath when possible, otherwise an absolute lexical path. */
export function canonicalDirectory(directory: string): string {
  try {
    return fs.realpathSync(directory);
  } catch {
    return path.resolve(directory);
  }
}

/**
 * Merge project lists (runtime registry, visited projects, current project),
 * deduping by canonical directory while preserving first-seen order.
 */
export function mergeProjectList(
  lists: readonly (readonly RuntimeProject[] | undefined)[],
): RuntimeProject[] {
  const seen = new Set<string>();
  const out: RuntimeProject[] = [];
  for (const list of lists) {
    for (const project of list ?? []) {
      const key = canonicalDirectory(project.directory);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        directory: project.directory,
        ...(project.name ? { name: project.name } : {}),
      });
    }
  }
  return out;
}

export interface ProjectReportInput {
  directory: string;
  name?: string;
  isCurrent: boolean;
  exists?: boolean;
  report: Report;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function locationKey(location: { path: string; scope: Scope }): string {
  return `${location.path}\u0000${location.scope}`;
}

function dedupeLocations<T extends { path: string; scope: Scope }>(locations: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const location of locations) {
    const key = locationKey(location);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(location);
  }
  return out;
}

function addDuplicateLocation(
  map: Map<string, DuplicateLocation[]>,
  kind: "mcp" | "skill" | "agent",
  name: string,
  location: DuplicateLocation,
): void {
  const key = `${kind}:${name}`;
  const list = map.get(key) ?? [];
  const identity = `${location.project ?? ""}\u0000${location.path}\u0000${location.scope}`;
  if (!list.some((item) => `${item.project ?? ""}\u0000${item.path}\u0000${item.scope}` === identity)) {
    list.push(location);
  }
  map.set(key, list);
}

function globalLocations(globalReport: Report): Map<string, DuplicateLocation[]> {
  const map = new Map<string, DuplicateLocation[]>();
  for (const server of globalReport.mcp) {
    addDuplicateLocation(map, "mcp", server.name, { path: server.source.path, scope: server.source.scope });
    for (const ref of server.overridden) addDuplicateLocation(map, "mcp", server.name, { path: ref.path, scope: ref.scope });
  }
  for (const skill of globalReport.skills) {
    addDuplicateLocation(map, "skill", skill.id, { path: skill.path, scope: skill.scope });
    for (const shadow of skill.shadowed) addDuplicateLocation(map, "skill", skill.id, { path: shadow.path, scope: shadow.scope });
  }
  for (const agent of globalReport.agents) {
    addDuplicateLocation(map, "agent", agent.id, { path: agent.path, scope: agent.scope });
    for (const shadow of agent.shadowed) addDuplicateLocation(map, "agent", agent.id, { path: shadow.path, scope: shadow.scope });
  }
  return map;
}

/** Compare per-project reports against the global baseline. */
export function compareProjectReports(
  globalReport: Report,
  inputs: readonly ProjectReportInput[],
): CrossProjectView {
  const global = {
    mcp: globalReport.mcp.map((server) => server.name).sort(),
    skills: globalReport.skills.map((skill) => skill.id).sort(),
    agents: globalReport.agents.map((agent) => agent.id).sort(),
  };
  const globalMcp = new Set(global.mcp);
  const globalSkills = new Set(global.skills);
  const globalAgents = new Set(global.agents);

  const duplicateMap = globalLocations(globalReport);
  const overviews: ProjectOverview[] = [];

  for (const input of inputs) {
    const report = input.report;
    const overrides: ProjectOverride[] = [];
    const additions: ProjectAddition[] = [];

    for (const server of report.mcp) {
      if (server.source.scope !== "project" || !isInside(input.directory, server.source.path)) continue;
      const winner: DefinitionLocation = { path: server.source.path, scope: server.source.scope };
      const overridden = dedupeLocations(
        server.overridden.map((ref) => ({ path: ref.path, scope: ref.scope })),
      );
      addDuplicateLocation(duplicateMap, "mcp", server.name, { project: input.directory, ...winner });
      for (const ref of overridden) {
        if (ref.scope === "project") {
          addDuplicateLocation(duplicateMap, "mcp", server.name, { project: input.directory, ...ref });
        }
      }
      if (globalMcp.has(server.name) || overridden.length > 0) {
        overrides.push({ kind: "mcp", name: server.name, winner, overridden });
      } else {
        additions.push({ kind: "mcp", name: server.name, ...winner });
      }
    }

    for (const skill of report.skills) {
      if (skill.scope !== "project" || !isInside(input.directory, skill.path)) continue;
      const winner: DefinitionLocation = { path: skill.path, scope: skill.scope };
      const overridden = dedupeLocations(
        skill.shadowed.map((shadow) => ({ path: shadow.path, scope: shadow.scope })),
      );
      addDuplicateLocation(duplicateMap, "skill", skill.id, { project: input.directory, ...winner });
      for (const ref of overridden) {
        if (ref.scope === "project") {
          addDuplicateLocation(duplicateMap, "skill", skill.id, { project: input.directory, ...ref });
        }
      }
      if (globalSkills.has(skill.id) || overridden.length > 0) {
        overrides.push({ kind: "skill", name: skill.id, winner, overridden });
      } else {
        additions.push({ kind: "skill", name: skill.id, ...winner });
      }
    }

    for (const agent of report.agents) {
      if (agent.scope !== "project" || !isInside(input.directory, agent.path)) continue;
      const winner: DefinitionLocation = { path: agent.path, scope: agent.scope };
      const overridden = dedupeLocations(
        agent.shadowed.map((shadow) => ({ path: shadow.path, scope: shadow.scope })),
      );
      addDuplicateLocation(duplicateMap, "agent", agent.id, { project: input.directory, ...winner });
      for (const ref of overridden) {
        if (ref.scope === "project") {
          addDuplicateLocation(duplicateMap, "agent", agent.id, { project: input.directory, ...ref });
        }
      }
      if (globalAgents.has(agent.id) || overridden.length > 0) {
        overrides.push({ kind: "agent", name: agent.id, winner, overridden });
      } else {
        additions.push({ kind: "agent", name: agent.id, ...winner });
      }
    }

    overrides.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    additions.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));

    overviews.push({
      directory: input.directory,
      name: input.name ?? path.basename(input.directory),
      isCurrent: input.isCurrent,
      exists: input.exists ?? true,
      layers: report.layers
        .filter((layer) => layer.scope === "project" && isInside(input.directory, layer.path))
        .map((layer) => ({ path: layer.path, scope: layer.scope, kind: layer.kind })),
      overrides,
      additions,
      duplicates: [],
    });
  }

  const duplicates: DuplicateEntry[] = [...duplicateMap.entries()]
    .filter(([, locations]) => locations.length > 1)
    .map(([key, locations]) => {
      const separator = key.indexOf(":");
      const kind = key.slice(0, separator) as DuplicateEntry["kind"];
      const name = key.slice(separator + 1);
      return {
        kind,
        name,
        locations: [...locations].sort((a, b) => {
          const project = (a.project ?? "").localeCompare(b.project ?? "");
          return project || a.path.localeCompare(b.path);
        }),
      };
    })
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));

  for (const overview of overviews) {
    overview.duplicates = duplicates.filter(
      (entry) =>
        entry.locations.some((location) => location.project === overview.directory) ||
        overview.overrides.some((override) => override.kind === entry.kind && override.name === entry.name),
    );
  }

  const weight = (overview: ProjectOverview) =>
    overview.overrides.length * 1000 + overview.additions.length * 10 + overview.duplicates.length;
  overviews.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    const diff = weight(b) - weight(a);
    if (diff !== 0) return diff;
    return a.directory.localeCompare(b.directory);
  });

  return { global, projects: overviews, duplicates };
}
