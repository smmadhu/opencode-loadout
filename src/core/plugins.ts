import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isPlainObject } from "./jsonc.ts";
import { ancestorDirs, type ResolvedPaths } from "./paths.ts";
import { redactText } from "./redact.ts";
import type {
  Diagnostic,
  LoadedLayer,
  Plugin,
  PluginConfigSource,
  PluginState,
  RuntimePlugin,
  Scope,
} from "./types.ts";

/**
 * Plugin inventory: runtime-loaded plugins (active/failed, with source and
 * features) merged with declarations from config `plugins` arrays and plugin
 * files discovered under `plugin/` and `plugins/` directories.
 */
export interface PluginInventory {
  plugins: Plugin[];
  diagnostics: Diagnostic[];
}

interface ConfigPluginDeclaration {
  action: "add" | "remove";
  target: string;
  resolved: string;
  optionsKeys?: string[];
  path: string;
  scope: Scope;
}

function resolveTarget(raw: string, configPath: string): string {
  if (raw.startsWith("file://")) {
    try {
      return fileURLToPath(raw);
    } catch {
      return raw;
    }
  }
  if (raw.startsWith("./") || raw.startsWith("../")) return path.resolve(path.dirname(configPath), raw);
  return raw;
}

function samePath(a: string, b: string): boolean {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

function runtimeSourceLabel(plugin: RuntimePlugin): string {
  const source = plugin.source;
  if (source.type === "builtin") return "built-in";
  if (source.type === "sdk") return "sdk";
  if (source.type === "local") return source.path ?? "local";
  if (source.type === "package") {
    const version = source.version ? `@${source.version}` : "";
    return `${source.target ?? "package"}${version}`;
  }
  return source.target ?? source.path ?? source.type;
}

function matchesRuntime(plugin: RuntimePlugin, target: string): boolean {
  const absolute = path.isAbsolute(target);
  if (absolute) {
    return plugin.source.type === "local" && plugin.source.path !== undefined && samePath(plugin.source.path, target);
  }
  if (plugin.id === target) return true;
  if (plugin.source.type === "package" && plugin.source.target === target) return true;
  if (plugin.id?.startsWith(`${target}@`)) return true;
  if (plugin.source.type === "package" && plugin.source.target?.startsWith(`${target}@`)) return true;
  return false;
}

function readDeclarations(layer: LoadedLayer, diagnostics: Diagnostic[]): ConfigPluginDeclaration[] {
  if (!layer.data) return [];
  const raw = layer.data.plugins;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    diagnostics.push({
      level: "warn",
      code: "plugin.config.invalid",
      message: `"plugins" must be an array of package names or { package, options } entries.`,
      path: layer.path,
    });
    return [];
  }
  const out: ConfigPluginDeclaration[] = [];
  for (const entry of raw) {
    let action: "add" | "remove" = "add";
    let target: string | undefined;
    let optionsKeys: string[] | undefined;
    if (typeof entry === "string") {
      if (entry.startsWith("-")) {
        action = "remove";
        target = entry.slice(1);
      } else {
        target = entry;
      }
    } else if (isPlainObject(entry)) {
      if (typeof entry.package === "string") {
        target = entry.package;
        if (isPlainObject(entry.options)) optionsKeys = Object.keys(entry.options);
      }
    }
    if (!target || target.trim() === "") {
      diagnostics.push({
        level: "warn",
        code: "plugin.config.invalid",
        message: `Invalid plugins entry ${JSON.stringify(entry)}; expected a package string or { package, options }.`,
        path: layer.path,
      });
      continue;
    }
    out.push({
      action,
      target,
      resolved: resolveTarget(target, layer.path),
      optionsKeys,
      path: layer.path,
      scope: layer.scope,
    });
  }
  return out;
}

function localPluginDirs(paths: ResolvedPaths): Array<{ root: string; scope: Scope }> {
  const out: Array<{ root: string; scope: Scope }> = [];
  out.push({ root: path.join(paths.systemConfigDir, "plugin"), scope: "system" });
  out.push({ root: path.join(paths.systemConfigDir, "plugins"), scope: "system" });
  out.push({ root: path.join(paths.configDir, "plugin"), scope: "global" });
  out.push({ root: path.join(paths.configDir, "plugins"), scope: "global" });
  for (const dir of ancestorDirs(paths.projectDir, "root-first")) {
    out.push({ root: path.join(dir, ".opencode", "plugin"), scope: "project" });
    out.push({ root: path.join(dir, ".opencode", "plugins"), scope: "project" });
  }
  return out;
}

function discoverLocalPlugins(paths: ResolvedPaths): Array<{ target: string; scope: Scope; path: string }> {
  const out: Array<{ target: string; scope: Scope; path: string }> = [];
  for (const spec of localPluginDirs(paths)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(spec.root, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(spec.root, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        out.push({ target: full, scope: spec.scope, path: full });
      } else if (stat.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".js"))) {
        out.push({ target: full, scope: spec.scope, path: full });
      }
    }
  }
  return out;
}

function pluginStateOrder(state: PluginState): number {
  switch (state) {
    case "failed":
      return 0;
    case "active":
      return 1;
    case "not loaded":
      return 2;
    case "discovered":
      return 3;
    case "configured":
      return 4;
    case "removed":
      return 5;
  }
}

export function buildPluginInventory(
  paths: ResolvedPaths,
  layers: readonly LoadedLayer[],
  runtimePlugins?: readonly RuntimePlugin[],
): PluginInventory {
  const diagnostics: Diagnostic[] = [];
  const entries: Plugin[] = [];
  const runtimeAvailable = runtimePlugins !== undefined;

  if (runtimePlugins) {
    for (const rp of runtimePlugins) {
      const id = rp.id ?? runtimeSourceLabel(rp);
      const failed = rp.state.status !== "active";
      const error = failed && rp.state.error ? redactText(rp.state.error) : undefined;
      entries.push({
        id,
        sourceType:
          rp.source.type === "builtin" ||
          rp.source.type === "package" ||
          rp.source.type === "local" ||
          rp.source.type === "sdk"
            ? rp.source.type
            : "config",
        sourceLabel: runtimeSourceLabel(rp),
        ...(rp.source.type === "local" && rp.source.path ? { sourcePath: rp.source.path } : {}),
        ...(rp.source.type === "local" && rp.source.path ? { target: rp.source.path } : {}),
        ...(rp.source.type === "package" && rp.source.target ? { target: rp.source.target } : {}),
        ...(rp.source.type === "package" && rp.source.version ? { version: rp.source.version } : {}),
        state: failed ? "failed" : "active",
        ...(error ? { error } : {}),
        ...(rp.source.outdated === true ? { outdated: true } : {}),
        ...(rp.source.updating === true ? { updating: true } : {}),
        features: Object.entries(rp.features ?? {})
          .filter(([, enabled]) => enabled === true)
          .map(([name]) => name),
        origin: "runtime",
      });
      if (failed) {
        diagnostics.push({
          level: "error",
          code: "plugin.failed",
          message: `Plugin "${id}" failed to load${error ? `: ${error}` : "."}`,
          entity: id,
        });
      }
    }
  }

  const findRuntime = (target: string) => entries.find((entry) => entry.origin === "runtime" && matchesRuntimeByEntry(entry, target));

  // Config declarations, in layer order (low → high precedence).
  for (const layer of layers) {
    for (const decl of readDeclarations(layer, diagnostics)) {
      const sourceRef: PluginConfigSource = { path: decl.path, scope: decl.scope };
      if (decl.action === "remove") {
        const existing =
          entries.find(
            (entry) =>
              entry.id === decl.target ||
              (decl.resolved.startsWith(path.sep) && entry.sourcePath !== undefined && samePath(entry.sourcePath, decl.resolved)) ||
              entry.sourceLabel === decl.target,
          ) ?? undefined;
        if (existing) {
          existing.state = "removed";
          existing.removed = true;
          delete existing.error;
          existing.configPath = decl.path;
          existing.scope = decl.scope;
        } else {
          entries.push({
            id: decl.target,
            sourceType: path.isAbsolute(decl.resolved) ? "local" : "package",
            sourceLabel: decl.target,
            target: decl.target,
            ...(path.isAbsolute(decl.resolved) ? { sourcePath: decl.resolved } : {}),
            state: "removed",
            removed: true,
            features: [],
            origin: "config",
            configPath: decl.path,
            scope: decl.scope,
          });
        }
        continue;
      }

      const runtimeMatch = runtimeAvailable ? findRuntime(decl.resolved) : undefined;
      if (runtimeMatch) {
        const previous = runtimeMatch.shadowed ?? [];
        if (runtimeMatch.configPath && runtimeMatch.configPath !== decl.path) {
          runtimeMatch.shadowed = [...previous, { path: runtimeMatch.configPath, scope: runtimeMatch.scope ?? decl.scope }];
        } else if (!runtimeMatch.shadowed) {
          runtimeMatch.shadowed = previous;
        }
        runtimeMatch.configPath = decl.path;
        runtimeMatch.scope = decl.scope;
        if (decl.optionsKeys) runtimeMatch.optionsKeys = decl.optionsKeys;
        continue;
      }

      const key = path.isAbsolute(decl.resolved) ? path.resolve(decl.resolved) : decl.target;
      const existing = entries.find(
        (entry) =>
          entry.origin !== "runtime" &&
          (entry.id === decl.target ||
            (entry.sourcePath !== undefined && path.isAbsolute(decl.resolved) && samePath(entry.sourcePath, decl.resolved))),
      );
      if (existing) {
        if (existing.configPath && existing.configPath !== decl.path) {
          existing.shadowed = [...(existing.shadowed ?? []), { path: existing.configPath, scope: existing.scope ?? decl.scope }];
        }
        existing.configPath = decl.path;
        existing.scope = decl.scope;
        if (decl.optionsKeys) existing.optionsKeys = decl.optionsKeys;
        if (existing.state === "removed") {
          existing.state = runtimeAvailable ? "not loaded" : "configured";
          delete existing.removed;
        }
        continue;
      }

      entries.push({
        id: key,
        sourceType: path.isAbsolute(decl.resolved) ? "local" : "package",
        sourceLabel: decl.target,
        target: decl.target,
        ...(path.isAbsolute(decl.resolved) ? { sourcePath: decl.resolved } : {}),
        state: runtimeAvailable ? "not loaded" : "configured",
        features: [],
        origin: "config",
        configPath: decl.path,
        scope: decl.scope,
        ...(decl.optionsKeys ? { optionsKeys: decl.optionsKeys } : {}),
      });
      if (runtimeAvailable) {
        diagnostics.push({
          level: "warn",
          code: "plugin.config.unloaded",
          message: `Plugin "${decl.target}" is declared in ${decl.path} but was not reported by the running service.`,
          entity: decl.target,
          path: decl.path,
        });
      }
    }
  }

  // Local plugin files/directories under plugin/ and plugins/.
  for (const local of discoverLocalPlugins(paths)) {
    const existing = entries.find(
      (entry) =>
        (entry.sourcePath !== undefined && samePath(entry.sourcePath, local.target)) ||
        entry.id === local.target,
    );
    if (existing) {
      existing.scope = existing.scope ?? local.scope;
      continue;
    }
    const runtimeMatch = runtimeAvailable ? findRuntime(local.target) : undefined;
    if (runtimeMatch) {
      runtimeMatch.scope = runtimeMatch.scope ?? local.scope;
      continue;
    }
    entries.push({
      id: local.target,
      sourceType: "local",
      sourceLabel: local.target,
      target: local.target,
      sourcePath: local.target,
      state: "discovered",
      features: [],
      origin: "local",
      scope: local.scope,
    });
    if (runtimeAvailable) {
      diagnostics.push({
        level: "warn",
        code: "plugin.local.unloaded",
        message: `Local plugin at ${local.target} was discovered on disk but not reported by the running service.`,
        entity: local.target,
        path: local.path,
      });
    }
  }

  entries.sort((a, b) => {
    const state = pluginStateOrder(a.state) - pluginStateOrder(b.state);
    if (state !== 0) return state;
    return a.id.localeCompare(b.id);
  });
  return { plugins: entries, diagnostics };
}

function matchesRuntimeByEntry(entry: Plugin, target: string): boolean {
  if (entry.id === target || entry.sourceLabel === target) return true;
  if (entry.sourceType === "local" && entry.sourcePath !== undefined && path.isAbsolute(target)) {
    return samePath(entry.sourcePath, target);
  }
  if (entry.sourceType === "package") {
    return entry.sourceLabel === target || entry.sourceLabel.startsWith(`${target}@`);
  }
  return false;
}
