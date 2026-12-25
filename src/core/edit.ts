import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyEdits, modify } from "jsonc-parser";

import { recordBackups } from "./backups.ts";
import { discoverLayers } from "./config.ts";
import { lineDiff } from "./diff.ts";
import { nextFreePath, stamp, writeFileAtomic } from "./fs-util.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { assertValidFrontmatter, updateFrontmatterFields, updateSkillFrontmatter } from "./frontmatter-edit.ts";
import { isPlainObject, parseJsonc } from "./jsonc.ts";
import { buildMcpInventory } from "./mcp.ts";
import { resolvePaths, type PathInput, type ResolvedPaths } from "./paths.ts";
import { redactText, sanitizeConfigPreview } from "./redact.ts";
import { buildReport } from "./report.ts";
import { resolveAutoinvoke } from "./skills.ts";
import type { LoadedLayer, McpServer, Scope, Skill } from "./types.ts";

/** Error caused by invalid input or an unsafe edit (safe to show to the user). */
export class EditError extends Error {}

export type EditScope = "global" | "project";

export interface EditContext extends PathInput {
  /** Compute the changes and diff without writing anything. */
  dryRun?: boolean;
}

export interface FileChange {
  file: string;
  scope: Scope;
  created: boolean;
  changed: boolean;
  backupPath?: string;
  diff: string[];
}

export interface EditResult {
  summary: string;
  changes: FileChange[];
  warnings: string[];
}

interface ConfigEdit {
  path: (string | number)[];
  value: unknown;
}

// ---------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------

function backupConfigFile(file: string): string {
  const backup = nextFreePath(`${file}.loadout-bak.${stamp()}`);
  fs.copyFileSync(file, backup);
  return backup;
}

function recordConfigBackup(paths: ResolvedPaths, change: FileChange, label: string, summary: string): void {
  if (!change.changed || !change.backupPath) return;
  recordBackups(paths, [
    {
      kind: "config",
      target: change.file,
      backupPath: change.backupPath,
      scope: change.scope,
      label,
      summary,
    },
  ]);
}

function skillBackupRoot(paths: ResolvedPaths): string {
  return path.join(paths.configDir, "loadout-backups", "skills", stamp());
}

function backupSkillFile(paths: ResolvedPaths, skillPath: string, id: string): string {
  const root = skillBackupRoot(paths);
  fs.mkdirSync(root, { recursive: true });
  const target = nextFreePath(path.join(root, `${id}-SKILL.md`));
  fs.copyFileSync(skillPath, target);
  return target;
}

function backupSkillEntry(paths: ResolvedPaths, skill: Skill): string {
  const root = skillBackupRoot(paths);
  fs.mkdirSync(root, { recursive: true });
  if (skill.format === "dir") {
    const dir = path.dirname(skill.path);
    const target = nextFreePath(path.join(root, skill.id));
    fs.cpSync(dir, target, { recursive: true });
    return target;
  }
  const target = nextFreePath(path.join(root, `${skill.id}.md`));
  fs.copyFileSync(skill.path, target);
  return target;
}

function inventory(paths: ResolvedPaths) {
  return buildReport({
    projectDir: paths.projectDir,
    homeDir: paths.homeDir,
    configDir: paths.configDir,
    systemConfigDir: paths.systemConfigDir,
    env: paths.env,
  });
}

function isInsideProject(file: string, projectDir: string): boolean {
  const relative = path.relative(path.resolve(projectDir), path.resolve(file));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function targetConfigFile(paths: ResolvedPaths, scope: EditScope): string {
  if (scope === "global") {
    const globalLayers = discoverLayers(paths).filter((layer) => layer.scope === "global");
    const chosen = globalLayers[globalLayers.length - 1];
    return chosen ? chosen.path : path.join(paths.configDir, "opencode.json");
  }
  // Only reuse project config files inside the project itself; an ancestor's
  // config (e.g. ../.opencode/opencode.json) belongs to parent/sibling projects.
  const localLayers = discoverLayers(paths).filter(
    (layer) => layer.scope === "project" && isInsideProject(layer.path, paths.projectDir),
  );
  const chosen = localLayers[localLayers.length - 1];
  return chosen ? chosen.path : path.join(paths.projectDir, ".opencode", "opencode.json");
}

function applyConfigEdits(
  file: string,
  scope: Scope,
  edits: ConfigEdit[],
  options: { dryRun?: boolean },
): FileChange {
  let existed = false;
  let before = "";
  try {
    before = fs.readFileSync(file, "utf8");
    existed = true;
  } catch {
    before = `{\n  "$schema": "https://opencode.ai/config.json"\n}\n`;
  }

  if (existed) {
    const parsed = parseJsonc(before);
    if (!parsed.ok) throw new EditError(`Cannot edit ${file}: existing config is not valid JSONC (${parsed.error}).`);
    if (!isPlainObject(parsed.value)) throw new EditError(`Cannot edit ${file}: config root is not an object.`);
  }

  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: "\n" };
  let current = before;
  for (const edit of edits) {
    const textEdits = modify(current, edit.path, edit.value, { formattingOptions });
    current = applyEdits(current, textEdits);
  }

  const after = parseJsonc(current);
  if (!after.ok || !isPlainObject(after.value)) {
    throw new EditError(
      `Refusing to write invalid config to ${file}: ${after.ok ? "root is not an object" : after.error}.`,
    );
  }

  if (current === before) {
    return { file, scope, created: false, changed: false, diff: [] };
  }

  const diff = lineDiff(existed ? sanitizeConfigPreview(before) : "", sanitizeConfigPreview(current));
  if (options.dryRun) {
    return { file, scope, created: !existed, changed: true, diff };
  }

  let backupPath: string | undefined;
  if (existed) backupPath = backupConfigFile(file);
  writeFileAtomic(file, current);
  return { file, scope, created: !existed, changed: true, backupPath, diff };
}

// ---------------------------------------------------------------------------
// MCP definitions
// ---------------------------------------------------------------------------

export interface McpServerInput {
  type: "local" | "remote";
  command?: string[];
  url?: string;
  cwd?: string;
  environment?: Record<string, string>;
  headers?: Record<string, string>;
  disabled?: boolean;
  codemode?: boolean;
  protocol?: string;
  pool?: boolean;
  timeout?: number | Record<string, number>;
}

/** Build a clean config object from structured input (omits unset optional fields). */
export function mcpDefinitionFromInput(input: McpServerInput): Record<string, unknown> {
  const definition: Record<string, unknown> = { type: input.type };
  if (input.type === "local" && input.command !== undefined) definition.command = input.command;
  if (input.type === "remote" && input.url !== undefined) definition.url = input.url;
  if (input.cwd !== undefined) definition.cwd = input.cwd;
  if (input.environment && Object.keys(input.environment).length > 0) definition.environment = input.environment;
  if (input.headers && Object.keys(input.headers).length > 0) definition.headers = input.headers;
  if (input.disabled === true) definition.disabled = true;
  if (input.codemode !== undefined) definition.codemode = input.codemode;
  if (input.protocol !== undefined) definition.protocol = input.protocol;
  if (input.pool !== undefined) definition.pool = input.pool;
  if (input.timeout !== undefined) definition.timeout = input.timeout;
  return definition;
}

export function validateServerName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new EditError(
      `Invalid MCP server name "${name}": use letters, digits, dots, underscores or hyphens (must start with a letter or digit).`,
    );
  }
}

export function validateMcpDefinition(name: string, definition: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
  const layer: LoadedLayer = {
    path: "<edit>",
    scope: "project",
    kind: "project-direct",
    order: 0,
    data: { mcp: { servers: { [name]: definition } } },
  };
  const diagnostics = buildMcpInventory([layer], env).diagnostics.filter((item) => item.level === "error");
  if (diagnostics.length > 0) {
    throw new EditError(diagnostics.map((item) => item.message).join(" "));
  }
}

interface ServerLocation {
  layer: LoadedLayer;
  legacy: boolean;
  definition: Record<string, unknown>;
}

function findServerInLayers(
  layers: LoadedLayer[],
  name: string,
  predicate?: (layer: LoadedLayer) => boolean,
): ServerLocation | undefined {
  let found: ServerLocation | undefined;
  for (const layer of layers) {
    if (!layer.data) continue;
    if (predicate && !predicate(layer)) continue;
    const mcp = layer.data.mcp;
    if (!isPlainObject(mcp)) continue;

    const servers = mcp.servers;
    if (isPlainObject(servers) && name in servers && isPlainObject(servers[name])) {
      found = { layer, legacy: false, definition: servers[name] as Record<string, unknown> };
      continue;
    }
    const direct = mcp[name];
    if (
      name !== "servers" &&
      name !== "timeout" &&
      isPlainObject(direct) &&
      (direct.type === "local" || direct.type === "remote" || "command" in direct || "url" in direct)
    ) {
      found = { layer, legacy: true, definition: direct as Record<string, unknown> };
    }
  }
  return found;
}

/** Raw definition of a configured server (for merging edits), including secrets as stored. */
export function readMcpServerDefinition(
  options: PathInput & { name: string; scope?: EditScope },
): { definition: Record<string, unknown>; scope: Scope; file: string; legacy: boolean } | undefined {
  const paths = resolvePaths(options);
  const layers = discoverLayers(paths);
  const location = findServerInLayers(layers, options.name, (layer) => !options.scope || layer.scope === options.scope);
  if (!location) return undefined;
  return {
    definition: structuredClone(location.definition),
    scope: location.layer.scope,
    file: location.layer.path,
    legacy: location.legacy,
  };
}

export function addMcpServer(
  options: EditContext & { name: string; scope: EditScope; definition: Record<string, unknown>; force?: boolean },
): EditResult {
  const paths = resolvePaths(options);
  validateServerName(options.name);
  validateMcpDefinition(options.name, options.definition, paths.env);

  const report = inventory(paths);
  const existing = report.mcp.find((server) => server.name === options.name);
  const target = targetConfigFile(paths, options.scope);
  const warnings: string[] = [];

  if (existing && !options.force) {
    throw new EditError(
      `MCP server "${options.name}" already exists in ${existing.source.path}. Use edit (or --force) instead.`,
    );
  }
  if (existing && existing.source.path !== target) {
    warnings.push(
      `MCP server "${options.name}" is also defined in ${existing.source.path}; precedence decides which definition wins.`,
    );
  }

  const edits: ConfigEdit[] = [];
  if (existing?.legacyFormat && existing.source.path === target) {
    edits.push({ path: ["mcp", options.name], value: undefined });
  }
  edits.push({ path: ["mcp", "servers", options.name], value: options.definition });

  const change = applyConfigEdits(target, options.scope, edits, { dryRun: options.dryRun });
  const summary = `${change.changed ? (existing ? "Updated" : "Added") : "Unchanged"} MCP server "${options.name}" in ${target}`;
  recordConfigBackup(paths, change, `mcp:${options.name}`, summary);
  return { summary, changes: [change], warnings };
}

export function editMcpServer(
  options: EditContext & { name: string; definition: Record<string, unknown>; scope?: EditScope },
): EditResult {
  const paths = resolvePaths(options);
  validateServerName(options.name);
  validateMcpDefinition(options.name, options.definition, paths.env);

  const report = inventory(paths);
  const existing = report.mcp.find((server) => server.name === options.name);
  if (!existing) throw new EditError(`MCP server "${options.name}" was not found in configuration.`);

  const layers = discoverLayers(paths);
  const location = findServerInLayers(layers, options.name, (layer) => !options.scope || layer.scope === options.scope);
  if (!location) {
    throw new EditError(`MCP server "${options.name}" is not defined in ${options.scope} configuration.`);
  }

  const warnings: string[] = [];
  if (location.layer.path !== existing.source.path) {
    warnings.push(
      `The definition in ${existing.source.path} currently takes precedence over ${location.layer.path}.`,
    );
  }

  const edits: ConfigEdit[] = [];
  if (location.legacy) {
    edits.push({ path: ["mcp", options.name], value: undefined });
    edits.push({ path: ["mcp", "servers", options.name], value: options.definition });
  } else {
    edits.push({ path: ["mcp", "servers", options.name], value: options.definition });
  }

  const change = applyConfigEdits(location.layer.path, location.layer.scope, edits, { dryRun: options.dryRun });
  const migrated = location.legacy ? " (migrated from legacy mcp.<name> to mcp.servers)" : "";
  const summary = `${change.changed ? "Updated" : "Unchanged"} MCP server "${options.name}" in ${location.layer.path}${migrated}`;
  recordConfigBackup(paths, change, `mcp:${options.name}`, summary);
  return { summary, changes: [change], warnings };
}

export function removeMcpServer(options: EditContext & { name: string; scope?: EditScope }): EditResult {
  const paths = resolvePaths(options);
  const report = inventory(paths);
  const existing = report.mcp.find((server) => server.name === options.name);
  if (!existing) throw new EditError(`MCP server "${options.name}" was not found in configuration.`);

  const layers = discoverLayers(paths);
  const location = findServerInLayers(layers, options.name, (layer) => !options.scope || layer.scope === options.scope);
  if (!location) {
    throw new EditError(`MCP server "${options.name}" is not defined in ${options.scope} configuration.`);
  }

  const warnings: string[] = [];
  if (location.layer.path === existing.source.path && existing.overridden.length > 0) {
    warnings.push(
      `Lower-precedence definition(s) in ${existing.overridden.map((item) => item.path).join(", ")} will become active after removing this one.`,
    );
  }

  const edit: ConfigEdit = location.legacy
    ? { path: ["mcp", options.name], value: undefined }
    : { path: ["mcp", "servers", options.name], value: undefined };
  const change = applyConfigEdits(location.layer.path, location.layer.scope, [edit], { dryRun: options.dryRun });
  const summary = `Removed MCP server "${options.name}" from ${location.layer.path}`;
  recordConfigBackup(paths, change, `mcp:${options.name}`, summary);
  return { summary, changes: [change], warnings };
}

export function setMcpDisabled(
  options: EditContext & { name: string; disabled: boolean; scope?: EditScope },
): EditResult {
  const paths = resolvePaths(options);
  const report = inventory(paths);
  const existing = report.mcp.find((server) => server.name === options.name);
  if (!existing) throw new EditError(`MCP server "${options.name}" was not found in configuration.`);

  const layers = discoverLayers(paths);
  const location = findServerInLayers(layers, options.name, (layer) => !options.scope || layer.scope === options.scope);
  if (!location) {
    throw new EditError(`MCP server "${options.name}" is not defined in ${options.scope} configuration.`);
  }

  const warnings: string[] = [];
  const isWinning = location.layer.path === existing.source.path;
  if (isWinning && existing.disabled === options.disabled) {
    return {
      summary: `MCP server "${options.name}" is already ${options.disabled ? "disabled" : "enabled"}.`,
      changes: [],
      warnings: [],
    };
  }
  if (!isWinning) {
    warnings.push(
      `The definition in ${existing.source.path} currently takes precedence over ${location.layer.path}.`,
    );
  }

  const edit: ConfigEdit = location.legacy
    ? { path: ["mcp", options.name, "disabled"], value: options.disabled ? true : undefined }
    : { path: ["mcp", "servers", options.name, "disabled"], value: options.disabled ? true : undefined };
  const change = applyConfigEdits(location.layer.path, location.layer.scope, [edit], { dryRun: options.dryRun });
  const summary = `${options.disabled ? "Disabled" : "Enabled"} MCP server "${options.name}" in ${location.layer.path}`;
  recordConfigBackup(paths, change, `mcp:${options.name}`, summary);
  return { summary, changes: [change], warnings };
}

// ---------------------------------------------------------------------------
// Config plugin directives
// ---------------------------------------------------------------------------

interface PluginConfigEntryInfo {
  index: number;
  target: string;
  remove: boolean;
}

function resolvePluginConfigTarget(raw: string, configPath: string): string {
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

function parsePluginConfigEntries(rawEntries: readonly unknown[]): PluginConfigEntryInfo[] {
  const out: PluginConfigEntryInfo[] = [];
  rawEntries.forEach((entry, index) => {
    if (typeof entry === "string") {
      if (entry.startsWith("-")) {
        const target = entry.slice(1);
        if (target.trim() !== "") out.push({ index, target, remove: true });
      } else if (entry.trim() !== "") {
        out.push({ index, target: entry, remove: false });
      }
      return;
    }
    if (isPlainObject(entry) && typeof entry.package === "string" && entry.package.trim() !== "") {
      out.push({ index, target: entry.package, remove: false });
    }
  });
  return out;
}

function samePluginConfigTarget(
  rawTarget: string,
  configPath: string,
  options: { target?: string; resolved?: string },
): boolean {
  if (options.target !== undefined && rawTarget === options.target) return true;
  if (options.resolved === undefined) return false;
  const resolved = resolvePluginConfigTarget(rawTarget, configPath);
  if (resolved === options.resolved) return true;
  return (
    path.isAbsolute(resolved) &&
    path.isAbsolute(options.resolved) &&
    path.resolve(resolved) === path.resolve(options.resolved)
  );
}

function readPluginConfigEntries(layer: LoadedLayer | undefined, file: string): unknown[] {
  if (!layer || !layer.data || layer.data.plugins === undefined) return [];
  if (!Array.isArray(layer.data.plugins)) throw new EditError(`Cannot edit ${file}: "plugins" must be an array.`);
  return layer.data.plugins;
}

function resolvePluginConfigFile(
  paths: ResolvedPaths,
  options: { scope?: EditScope; configPath?: string },
): { layer?: LoadedLayer; file: string; scope: EditScope } {
  const layers = discoverLayers(paths);
  if (options.configPath) {
    const layer = layers.find((item) => path.resolve(item.path) === path.resolve(options.configPath!));
    if (!layer) throw new EditError(`Config file ${options.configPath} is not an active configuration layer.`);
    if (layer.scope === "system") throw new EditError(`Refusing to edit system config ${layer.path}.`);
    return { layer, file: layer.path, scope: layer.scope === "project" ? "project" : "global" };
  }
  const scope = options.scope ?? "project";
  const file = targetConfigFile(paths, scope);
  const layer = layers.find((item) => path.resolve(item.path) === path.resolve(file));
  if (layer?.scope === "system") throw new EditError(`Refusing to edit system config ${layer.path}.`);
  return { layer, file, scope };
}

/**
 * Enable a plugin in a config layer's `plugins` array. Replaces a matching
 * `"-target"` remove directive (or removes extra remove directives), appends
 * the target when absent, and preserves an existing add entry.
 */
export function setPluginConfigEnabled(
  options: EditContext & {
    target: string;
    resolved?: string;
    scope?: EditScope;
    configPath?: string;
  },
): EditResult {
  const paths = resolvePaths(options);
  const target = options.target.trim();
  if (target === "") throw new EditError("A plugin target is required.");

  const { layer, file, scope } = resolvePluginConfigFile(paths, options);
  const entries = readPluginConfigEntries(layer, file);
  const matches = parsePluginConfigEntries(entries).filter((entry) =>
    samePluginConfigTarget(entry.target, file, { target: options.target, resolved: options.resolved }),
  );
  const adds = matches.filter((entry) => !entry.remove);
  const removes = matches.filter((entry) => entry.remove);
  const edits: ConfigEdit[] = [];

  if (adds.length > 0) {
    for (const entry of [...removes].sort((a, b) => b.index - a.index)) {
      edits.push({ path: ["plugins", entry.index], value: undefined });
    }
  } else if (removes.length > 0) {
    const sorted = [...removes].sort((a, b) => b.index - a.index);
    const first = sorted[sorted.length - 1]!;
    for (const entry of sorted.slice(0, -1)) {
      edits.push({ path: ["plugins", entry.index], value: undefined });
    }
    edits.push({ path: ["plugins", first.index], value: target });
  } else if (layer && layer.data && layer.data.plugins !== undefined) {
    edits.push({ path: ["plugins", entries.length], value: target });
  } else {
    edits.push({ path: ["plugins"], value: [target] });
  }

  if (edits.length === 0) {
    return {
      summary: `Plugin "${target}" is already enabled in ${file}.`,
      changes: [{ file, scope, created: false, changed: false, diff: [] }],
      warnings: [],
    };
  }

  const change = applyConfigEdits(file, scope, edits, { dryRun: options.dryRun });
  const summary = `${change.changed ? "Enabled" : "Unchanged"} plugin "${target}" in ${file}`;
  recordConfigBackup(paths, change, `plugin:${target}`, summary);
  return { summary, changes: [change], warnings: [] };
}

/** Remove matching add entries for a plugin from a config layer's `plugins` array. */
export function removePluginFromConfig(
  options: EditContext & {
    target: string;
    resolved?: string;
    scope?: EditScope;
    configPath?: string;
  },
): EditResult {
  const paths = resolvePaths(options);
  const target = options.target.trim();
  if (target === "") throw new EditError("A plugin target is required.");

  const layers = discoverLayers(paths);
  let layer: LoadedLayer | undefined;
  let file: string;
  let scope: EditScope = options.scope ?? "project";

  if (options.configPath) {
    const resolvedFile = resolvePluginConfigFile(paths, options);
    layer = resolvedFile.layer;
    file = resolvedFile.file;
    scope = resolvedFile.scope;
  } else {
    const candidateScope = options.scope ?? "project";
    layer = [...layers]
      .reverse()
      .find(
        (item) =>
          item.scope === candidateScope &&
          item.data &&
          Array.isArray(item.data.plugins) &&
          parsePluginConfigEntries(item.data.plugins).some(
            (entry) =>
              !entry.remove &&
              samePluginConfigTarget(entry.target, item.path, {
                target: options.target,
                resolved: options.resolved,
              }),
          ),
      );
    file = layer?.path ?? targetConfigFile(paths, candidateScope);
    if (layer?.scope === "system") throw new EditError(`Refusing to edit system config ${layer.path}.`);
    scope = layer ? (layer.scope === "project" ? "project" : "global") : candidateScope;
  }

  const entries = readPluginConfigEntries(layer, file);
  const adds = parsePluginConfigEntries(entries).filter(
    (entry) =>
      !entry.remove &&
      samePluginConfigTarget(entry.target, file, { target: options.target, resolved: options.resolved }),
  );
  if (adds.length === 0) {
    throw new EditError(`Plugin "${target}" is not enabled in ${file}.`);
  }

  const edits: ConfigEdit[] = [...adds]
    .sort((a, b) => b.index - a.index)
    .map((entry) => ({ path: ["plugins", entry.index], value: undefined }));
  const change = applyConfigEdits(file, scope, edits, { dryRun: options.dryRun });
  const summary = `${change.changed ? "Removed" : "Unchanged"} plugin "${target}" from ${file}`;
  recordConfigBackup(paths, change, `plugin:${target}`, summary);
  return { summary, changes: [change], warnings: [] };
}

// ---------------------------------------------------------------------------
// Agents (markdown + config)
// ---------------------------------------------------------------------------

function configEditScope(layer: LoadedLayer): EditScope {
  if (layer.scope === "system") throw new EditError(`Refusing to edit system config ${layer.path}.`);
  return layer.scope === "project" ? "project" : "global";
}

function configLayerByPath(paths: ResolvedPaths, file: string): LoadedLayer | undefined {
  return discoverLayers(paths).find((layer) => path.resolve(layer.path) === path.resolve(file));
}

function backupTextFile(paths: ResolvedPaths, folder: string, file: string, name: string): string {
  const root = path.join(paths.configDir, "loadout-backups", folder, stamp());
  fs.mkdirSync(root, { recursive: true });
  const target = nextFreePath(path.join(root, name));
  fs.copyFileSync(file, target);
  return target;
}

function safeFilePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "-");
}

export function validateAgentId(id: string): void {
  const parts = id.split("/");
  if (
    id.length === 0 ||
    id.length > 128 ||
    parts.some((part) => part === "" || part === "." || part === ".." || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part))
  ) {
    throw new EditError(
      `Invalid agent ID "${id}": use path-safe segments (letters, digits, dots, underscores, hyphens), optionally separated by /.`,
    );
  }
}

function validateAgentMode(mode: string): string {
  if (mode !== "primary" && mode !== "subagent" && mode !== "all") {
    throw new EditError(`Invalid agent mode "${mode}" (expected primary, subagent or all).`);
  }
  return mode;
}

function agentFileRoot(paths: ResolvedPaths, scope: EditScope): string {
  return scope === "global"
    ? path.join(paths.configDir, "agents")
    : path.join(paths.projectDir, ".opencode", "agents");
}

export function addAgent(
  options: EditContext & {
    id: string;
    scope: EditScope;
    description: string;
    mode?: string;
    model?: string;
    body?: string;
  },
): EditResult {
  const paths = resolvePaths(options);
  const id = options.id.trim();
  validateAgentId(id);
  const mode = validateAgentMode(options.mode ?? "primary");
  const description = options.description.replace(/\s+/g, " ").trim();
  if (description === "") throw new EditError("A non-empty description is required for an agent.");
  const model = options.model?.trim();

  const report = inventory(paths);
  const existing = report.agents.find((agent) => agent.id === id);
  if (existing) throw new EditError(`Agent "${id}" already exists at ${existing.path}.`);

  const file = path.join(agentFileRoot(paths, options.scope), ...id.split("/")) + ".md";
  if (fs.existsSync(file)) throw new EditError(`Path already exists: ${file}`);

  const fmLines = ["---", `description: ${yamlString(description)}`, `mode: ${mode}`];
  if (model) fmLines.push(`model: ${yamlString(model)}`);
  fmLines.push("---", "");
  const body =
    options.body && options.body.trim() !== ""
      ? options.body.replace(/\r\n?/g, "\n").trimEnd() + "\n"
      : `You are ${id}. Describe your role and constraints here.\n`;
  const content = fmLines.join("\n") + "\n" + body;

  const parsed = parseFrontmatter(content);
  if (parsed.error || parsed.data.description !== description || parsed.data.mode !== mode) {
    throw new EditError(`Could not build valid frontmatter for agent "${id}".`);
  }

  const diff = lineDiff("", content).map((line) => redactText(line));
  if (options.dryRun) {
    return {
      summary: `Would add agent "${id}" at ${file}`,
      changes: [{ file, scope: options.scope, created: true, changed: true, diff }],
      warnings: [],
    };
  }

  writeFileAtomic(file, content);
  return {
    summary: `Added agent "${id}" at ${file}`,
    changes: [{ file, scope: options.scope, created: true, changed: true, diff }],
    warnings: [],
  };
}

export function editAgent(
  options: EditContext & {
    id: string;
    description?: string;
    mode?: string;
    model?: string;
    hidden?: boolean;
    disabled?: boolean;
  },
): EditResult {
  const paths = resolvePaths(options);
  if (
    options.description === undefined &&
    options.mode === undefined &&
    options.model === undefined &&
    options.hidden === undefined &&
    options.disabled === undefined
  ) {
    throw new EditError("Nothing to edit: pass a description, mode, model, hidden or disabled change.");
  }

  const report = inventory(paths);
  const agent = report.agents.find((item) => item.id === options.id);
  if (!agent) throw new EditError(`Agent "${options.id}" was not found.`);
  const mode = options.mode === undefined ? undefined : validateAgentMode(options.mode.trim());
  const description =
    options.description === undefined ? undefined : options.description.replace(/\s+/g, " ").trim();
  const model = options.model === undefined ? undefined : options.model.trim();
  const warnings: string[] = [];
  if (description === "") warnings.push(`Agent "${agent.id}" now has no description.`);

  if (agent.origin === "config") {
    const layer = configLayerByPath(paths, agent.path);
    if (!layer) throw new EditError(`Config file ${agent.path} is no longer an active layer.`);
    const edits: ConfigEdit[] = [];
    if (description !== undefined) {
      edits.push({ path: ["agents", agent.id, "description"], value: description === "" ? undefined : description });
    }
    if (mode !== undefined) edits.push({ path: ["agents", agent.id, "mode"], value: mode });
    if (model !== undefined) edits.push({ path: ["agents", agent.id, "model"], value: model === "" ? undefined : model });
    if (options.hidden !== undefined) edits.push({ path: ["agents", agent.id, "hidden"], value: options.hidden });
    if (options.disabled !== undefined) edits.push({ path: ["agents", agent.id, "disabled"], value: options.disabled });
    const change = applyConfigEdits(layer.path, configEditScope(layer), edits, { dryRun: options.dryRun });
    const summary = `${change.changed ? "Updated" : "Unchanged"} agent "${agent.id}" in ${layer.path}`;
    recordConfigBackup(paths, change, `agent:${agent.id}`, summary);
    return { summary, changes: [change], warnings };
  }

  let before: string;
  try {
    before = fs.readFileSync(agent.path, "utf8");
  } catch (error) {
    throw new EditError(`Could not read ${agent.path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const updates: Array<{ key: string; value: string | number | boolean | null }> = [];
  if (description !== undefined) updates.push({ key: "description", value: description === "" ? null : description });
  if (mode !== undefined) updates.push({ key: "mode", value: mode });
  if (model !== undefined) updates.push({ key: "model", value: model === "" ? null : model });
  if (options.hidden !== undefined) updates.push({ key: "hidden", value: options.hidden });
  if (options.disabled !== undefined) updates.push({ key: "disabled", value: options.disabled });

  let after: string;
  try {
    after = updateFrontmatterFields(before, updates);
    const parsed = parseFrontmatter(after);
    if (parsed.error) throw new Error(parsed.error);
    if (description !== undefined && description !== "" && parsed.data.description !== description) {
      throw new Error("description did not round-trip through frontmatter");
    }
    if (mode !== undefined && parsed.data.mode !== mode) {
      throw new Error("mode did not round-trip through frontmatter");
    }
  } catch (error) {
    throw new EditError(`Could not edit agent "${agent.id}": ${error instanceof Error ? error.message : String(error)}`);
  }
  if (after === before) {
    return {
      summary: `No changes for agent "${agent.id}".`,
      changes: [{ file: agent.path, scope: agent.scope, created: false, changed: false, diff: [] }],
      warnings,
    };
  }
  const diff = lineDiff(before, after).map((line) => redactText(line));
  if (options.dryRun) {
    return {
      summary: `Would update agent "${agent.id}" (${agent.path})`,
      changes: [{ file: agent.path, scope: agent.scope, created: false, changed: true, diff }],
      warnings,
    };
  }
  const backupPath = backupTextFile(paths, "agents", agent.path, `${safeFilePart(agent.id)}.md`);
  writeFileAtomic(agent.path, after);
  const summary = `Updated agent "${agent.id}" (${agent.path})`;
  recordBackups(paths, [
    { kind: "agent-file", target: agent.path, backupPath, scope: agent.scope, label: `agent:${agent.id}`, summary },
  ]);
  return {
    summary,
    changes: [{ file: agent.path, scope: agent.scope, created: false, changed: true, backupPath, diff }],
    warnings,
  };
}

export function removeAgent(options: EditContext & { id: string }): EditResult {
  const paths = resolvePaths(options);
  const report = inventory(paths);
  const agent = report.agents.find((item) => item.id === options.id);
  if (!agent) throw new EditError(`Agent "${options.id}" was not found.`);
  const warnings: string[] = [];
  if (agent.shadowed.length > 0) {
    warnings.push(
      `Lower-precedence definition(s) in ${agent.shadowed.map((item) => item.path).join(", ")} will become active after removing this one.`,
    );
  }

  if (agent.origin === "config") {
    const layer = configLayerByPath(paths, agent.path);
    if (!layer) throw new EditError(`Config file ${agent.path} is no longer an active layer.`);
    const change = applyConfigEdits(
      layer.path,
      configEditScope(layer),
      [{ path: ["agents", agent.id], value: undefined }],
      { dryRun: options.dryRun },
    );
    const summary = `Removed agent "${agent.id}" from ${layer.path}`;
    recordConfigBackup(paths, change, `agent:${agent.id}`, summary);
    return { summary, changes: [change], warnings };
  }

  if (!agent.path.toLowerCase().endsWith(".md")) {
    throw new EditError(`Refusing to remove unexpected agent file ${agent.path}.`);
  }
  if (!fs.existsSync(agent.path)) throw new EditError(`Agent file not found: ${agent.path}`);
  const diff = [`- agent "${agent.id}"`, `- file ${agent.path}`];
  if (options.dryRun) {
    return {
      summary: `Would remove agent "${agent.id}" (${agent.path})`,
      changes: [{ file: agent.path, scope: agent.scope, created: false, changed: true, diff }],
      warnings,
    };
  }
  const backupPath = backupTextFile(paths, "agents", agent.path, `${safeFilePart(agent.id)}.md`);
  fs.unlinkSync(agent.path);
  const summary = `Removed agent "${agent.id}" (${agent.path})`;
  recordBackups(paths, [
    { kind: "agent-file", target: agent.path, backupPath, scope: agent.scope, label: `agent:${agent.id}`, summary },
  ]);
  return {
    summary,
    changes: [{ file: agent.path, scope: agent.scope, created: false, changed: true, backupPath, diff }],
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export function validateCommandName(name: string): void {
  if (
    name.length === 0 ||
    name.length > 100 ||
    !/^[A-Za-z0-9][A-Za-z0-9:._/-]*$/.test(name) ||
    name.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new EditError(
      `Invalid command name "${name}": use letters, digits, colons, dots, underscores, hyphens or / segments (no whitespace).`,
    );
  }
}

function commandConfigScope(layer: LoadedLayer): EditScope {
  return configEditScope(layer);
}

export function addCommand(
  options: EditContext & {
    name: string;
    scope: EditScope;
    template: string;
    description?: string;
    agent?: string;
    model?: string;
    subagent?: boolean;
    subtask?: boolean;
  },
): EditResult {
  const paths = resolvePaths(options);
  const name = options.name.trim();
  validateCommandName(name);
  const template = options.template.replace(/\r\n?/g, "\n");
  if (template.trim() === "") throw new EditError("Command template cannot be empty.");
  const description = options.description?.replace(/\s+/g, " ").trim();
  const agent = options.agent?.trim();
  const model = options.model?.trim();

  const report = inventory(paths);
  const existing = report.commands.find((command) => command.name === name && command.origin !== "runtime");
  if (existing) throw new EditError(`Command "${name}" already exists at ${existing.path}.`);

  const definition: Record<string, unknown> = { template };
  if (description) definition.description = description;
  if (agent) definition.agent = agent;
  if (model) definition.model = model;
  if (options.subagent !== undefined) definition.subagent = options.subagent;
  if (options.subtask !== undefined) definition.subtask = options.subtask;

  const file = targetConfigFile(paths, options.scope);
  const change = applyConfigEdits(file, options.scope, [{ path: ["commands", name], value: definition }], {
    dryRun: options.dryRun,
  });
  const summary = `${change.changed ? "Added" : "Unchanged"} command "${name}" in ${file}`;
  recordConfigBackup(paths, change, `command:${name}`, summary);
  return { summary, changes: [change], warnings: [] };
}

export function editCommand(
  options: EditContext & {
    name: string;
    template?: string;
    description?: string;
    agent?: string;
    model?: string;
    subagent?: boolean;
    subtask?: boolean;
  },
): EditResult {
  const paths = resolvePaths(options);
  if (
    options.template === undefined &&
    options.description === undefined &&
    options.agent === undefined &&
    options.model === undefined &&
    options.subagent === undefined &&
    options.subtask === undefined
  ) {
    throw new EditError("Nothing to edit: pass a template, description, agent, model, subagent or subtask change.");
  }
  const report = inventory(paths);
  const command = report.commands.find((item) => item.name === options.name);
  if (!command) throw new EditError(`Command "${options.name}" was not found.`);
  if (command.origin !== "config") {
    throw new EditError(`Command "${options.name}" is not config-defined; edit its markdown file directly.`);
  }
  const layer = configLayerByPath(paths, command.path ?? "");
  if (!layer) throw new EditError(`Config file ${command.path} is no longer an active layer.`);

  const edits: ConfigEdit[] = [];
  if (options.template !== undefined) {
    const template = options.template.replace(/\r\n?/g, "\n");
    if (template.trim() === "") throw new EditError("Command template cannot be empty.");
    edits.push({ path: ["commands", options.name, "template"], value: template });
  }
  if (options.description !== undefined) {
    const description = options.description.replace(/\s+/g, " ").trim();
    edits.push({ path: ["commands", options.name, "description"], value: description === "" ? undefined : description });
  }
  if (options.agent !== undefined) {
    const agent = options.agent.trim();
    edits.push({ path: ["commands", options.name, "agent"], value: agent === "" ? undefined : agent });
  }
  if (options.model !== undefined) {
    const model = options.model.trim();
    edits.push({ path: ["commands", options.name, "model"], value: model === "" ? undefined : model });
  }
  if (options.subagent !== undefined) edits.push({ path: ["commands", options.name, "subagent"], value: options.subagent });
  if (options.subtask !== undefined) edits.push({ path: ["commands", options.name, "subtask"], value: options.subtask });

  const change = applyConfigEdits(layer.path, commandConfigScope(layer), edits, { dryRun: options.dryRun });
  const summary = `${change.changed ? "Updated" : "Unchanged"} command "${options.name}" in ${layer.path}`;
  recordConfigBackup(paths, change, `command:${options.name}`, summary);
  return { summary, changes: [change], warnings: [] };
}

export function removeCommand(options: EditContext & { name: string }): EditResult {
  const paths = resolvePaths(options);
  const report = inventory(paths);
  const command = report.commands.find((item) => item.name === options.name);
  if (!command) throw new EditError(`Command "${options.name}" was not found.`);
  if (command.origin === "runtime") {
    throw new EditError(`Command "${options.name}" is built-in/runtime only and cannot be removed from config.`);
  }
  const warnings: string[] = [];
  if (command.shadowed.length > 0) {
    warnings.push(
      `Lower-precedence definition(s) in ${command.shadowed.map((item) => item.path).join(", ")} will become active after removing this one.`,
    );
  }

  if (command.origin === "config") {
    const layer = configLayerByPath(paths, command.path ?? "");
    if (!layer) throw new EditError(`Config file ${command.path} is no longer an active layer.`);
    const change = applyConfigEdits(
      layer.path,
      commandConfigScope(layer),
      [{ path: ["commands", options.name], value: undefined }],
      { dryRun: options.dryRun },
    );
    const summary = `Removed command "${options.name}" from ${layer.path}`;
    recordConfigBackup(paths, change, `command:${options.name}`, summary);
    return { summary, changes: [change], warnings };
  }

  const file = command.path!;
  if (!fs.existsSync(file)) throw new EditError(`Command file not found: ${file}`);
  const diff = [`- command "${options.name}"`, `- file ${file}`];
  if (options.dryRun) {
    return {
      summary: `Would remove command "${options.name}" (${file})`,
      changes: [{ file, scope: command.scope ?? "project", created: false, changed: true, diff }],
      warnings,
    };
  }
  const backupPath = backupTextFile(paths, "commands", file, `${safeFilePart(options.name)}.md`);
  fs.unlinkSync(file);
  const summary = `Removed command "${options.name}" (${file})`;
  recordBackups(paths, [
    {
      kind: "command-file",
      target: file,
      backupPath,
      scope: command.scope ?? "project",
      label: `command:${options.name}`,
      summary,
    },
  ]);
  return {
    summary,
    changes: [{ file, scope: command.scope ?? "project", created: false, changed: true, backupPath, diff }],
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export function validateSkillId(id: string): void {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || id.length > 64) {
    throw new EditError(
      `Invalid skill ID "${id}": use lowercase kebab-case (letters and digits separated by single hyphens, up to 64 characters).`,
    );
  }
}

function skillRoot(paths: ResolvedPaths, scope: EditScope): string {
  return scope === "global"
    ? path.join(paths.configDir, "skills")
    : path.join(paths.projectDir, ".opencode", "skills");
}

function yamlString(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9 .,()/_-]*$/.test(value) && !value.endsWith(" ") && !value.includes("  ")) {
    return value;
  }
  return JSON.stringify(value);
}

export function addSkill(
  options: EditContext & {
    id: string;
    scope: EditScope;
    name?: string;
    description: string;
    body?: string;
    autoinvoke?: boolean;
  },
): EditResult {
  const paths = resolvePaths(options);
  validateSkillId(options.id);

  const description = options.description.replace(/\s+/g, " ").trim();
  if (description === "") {
    throw new EditError("A non-empty description is required so the model can discover the skill.");
  }

  const report = inventory(paths);
  const existing = report.skills.find((skill) => skill.id === options.id);
  if (existing) {
    throw new EditError(`Skill "${options.id}" already exists at ${existing.path}.`);
  }

  const dir = path.join(skillRoot(paths, options.scope), options.id);
  const file = path.join(dir, "SKILL.md");
  if (fs.existsSync(dir) || fs.existsSync(file)) {
    throw new EditError(`Path already exists: ${dir}`);
  }

  const name = options.name?.trim();
  const fmLines = ["---"];
  if (name) fmLines.push(`name: ${yamlString(name)}`);
  fmLines.push(`description: ${yamlString(description)}`);
  if (options.autoinvoke === false) fmLines.push("metadata:", "  opencode/autoinvoke: false");
  fmLines.push("---", "");
  const body =
    options.body && options.body.trim() !== ""
      ? options.body.replace(/\r\n?/g, "\n").trimEnd() + "\n"
      : `# ${name || options.id}\n\nDescribe when and how to use this skill.\n`;
  const content = fmLines.join("\n") + "\n" + body;

  const parsed = parseFrontmatter(content);
  if (parsed.error || parsed.data.description !== description) {
    throw new EditError(`Could not build valid frontmatter for skill "${options.id}".`);
  }

  const diff = lineDiff("", content).map((line) => redactText(line));
  if (options.dryRun) {
    return {
      summary: `Would add skill "${options.id}" at ${file}`,
      changes: [{ file, scope: options.scope, created: true, changed: true, diff }],
      warnings: [],
    };
  }

  writeFileAtomic(file, content);
  return {
    summary: `Added skill "${options.id}" at ${file}`,
    changes: [{ file, scope: options.scope, created: true, changed: true, diff }],
    warnings: [],
  };
}

export function editSkill(
  options: EditContext & { id: string; name?: string; description?: string; autoinvoke?: boolean },
): EditResult {
  const paths = resolvePaths(options);
  if (options.name === undefined && options.description === undefined && options.autoinvoke === undefined) {
    throw new EditError("Nothing to edit: pass a name, description or autoinvoke change.");
  }

  const report = inventory(paths);
  const skill = report.skills.find((item) => item.id === options.id);
  if (!skill) throw new EditError(`Skill "${options.id}" was not found.`);

  let before: string;
  try {
    before = fs.readFileSync(skill.path, "utf8");
  } catch (error) {
    throw new EditError(`Could not read ${skill.path}: ${error instanceof Error ? error.message : String(error)}`);
  }

  let after: string;
  try {
    after = updateSkillFrontmatter(before, {
      name: options.name,
      description: options.description,
      autoinvoke: options.autoinvoke,
    });
  } catch (error) {
    throw new EditError(error instanceof Error ? error.message : String(error));
  }

  try {
    assertValidFrontmatter(after);
  } catch (error) {
    throw new EditError(error instanceof Error ? error.message : String(error));
  }

  const parsed = parseFrontmatter(after);
  if (options.description !== undefined) {
    const expected = options.description.replace(/\s+/g, " ").trim();
    const actual = typeof parsed.data.description === "string" ? parsed.data.description.trim() : "";
    if (expected !== actual) {
      throw new EditError("Refusing to write: the edited description did not round-trip through frontmatter.");
    }
  }
  if (options.autoinvoke !== undefined && resolveAutoinvoke(parsed.data) !== options.autoinvoke) {
    throw new EditError("Refusing to write: the edited autoinvoke flag did not round-trip through frontmatter.");
  }

  const warnings: string[] = [];
  if (options.autoinvoke === true && skill.permission.effect === "deny") {
    warnings.push(
      `Permission rule action=skill resource=${skill.permission.rule?.resource} still denies this skill; it stays hidden.`,
    );
  }
  if (options.description !== undefined && options.description.trim() === "") {
    warnings.push(`Skill "${options.id}" now has no description and will not be advertised to the model.`);
  }

  if (after === before) {
    return {
      summary: `No changes for skill "${options.id}".`,
      changes: [{ file: skill.path, scope: skill.scope, created: false, changed: false, diff: [] }],
      warnings,
    };
  }

  const diff = lineDiff(before, after).map((line) => redactText(line));
  if (options.dryRun) {
    return {
      summary: `Would update skill "${options.id}" (${skill.path})`,
      changes: [{ file: skill.path, scope: skill.scope, created: false, changed: true, diff }],
      warnings,
    };
  }

  const backupPath = backupSkillFile(paths, skill.path, skill.id);
  writeFileAtomic(skill.path, after);
  const summary = `Updated skill "${options.id}" (${skill.path})`;
  recordBackups(paths, [
    {
      kind: "skill-file",
      target: skill.path,
      backupPath,
      scope: skill.scope,
      label: `skill:${skill.id}`,
      summary,
    },
  ]);
  return {
    summary,
    changes: [{ file: skill.path, scope: skill.scope, created: false, changed: true, backupPath, diff }],
    warnings,
  };
}

export function removeSkill(options: EditContext & { id: string }): EditResult {
  const paths = resolvePaths(options);
  const report = inventory(paths);
  const skill = report.skills.find((item) => item.id === options.id);
  if (!skill) throw new EditError(`Skill "${options.id}" was not found.`);

  const warnings: string[] = [];
  if (skill.shadowed.length > 0) {
    warnings.push(
      `Lower-precedence definition(s) in ${skill.shadowed.map((item) => item.path).join(", ")} will become active after removing this one.`,
    );
  }

  const isDir = skill.format === "dir";
  const targetDir = isDir ? path.dirname(skill.path) : undefined;
  if (isDir && targetDir) {
    if (targetDir === skill.sourceRoot || path.dirname(targetDir) === path.dirname(skill.sourceRoot)) {
      throw new EditError(`Refusing to remove unexpected directory ${targetDir}.`);
    }
  }

  const diff = isDir
    ? [`- skill "${skill.id}"`, `- directory ${targetDir}`]
    : [`- skill "${skill.id}"`, `- file ${skill.path}`];

  if (options.dryRun) {
    return {
      summary: `Would remove skill "${skill.id}" (${skill.path})`,
      changes: [{ file: skill.path, scope: skill.scope, created: false, changed: true, diff }],
      warnings,
    };
  }

  const backupPath = backupSkillEntry(paths, skill);
  if (isDir && targetDir) fs.rmSync(targetDir, { recursive: true, force: false });
  else fs.unlinkSync(skill.path);

  const summary = `Removed skill "${skill.id}" (${skill.path})`;
  recordBackups(paths, [
    {
      kind: isDir ? "skill-dir" : "skill-file",
      target: isDir && targetDir ? targetDir : skill.path,
      backupPath,
      scope: skill.scope,
      label: `skill:${skill.id}`,
      summary,
    },
  ]);
  return {
    summary,
    changes: [{ file: skill.path, scope: skill.scope, created: false, changed: true, backupPath, diff }],
    warnings,
  };
}

/** Helper for callers that need the current winning server/skill from the report. */
export function currentMcpServer(paths: ResolvedPaths, name: string): McpServer | undefined {
  return inventory(paths).mcp.find((server) => server.name === name);
}
