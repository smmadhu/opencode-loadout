import fs from "node:fs";
import path from "node:path";

import { coerceBoolean, parseFrontmatter } from "./frontmatter.ts";
import { isPlainObject } from "./jsonc.ts";
import { ancestorDirs, type ResolvedPaths } from "./paths.ts";
import type { Agent, AgentPermissionRule, Diagnostic, LoadedLayer, Scope } from "./types.ts";

/**
 * Agent discovery following OpenCode V2's rules.
 *
 * Markdown agents, lowest to highest precedence:
 *   1. system `agents/`, `agent/`, `mode/`, `modes/`
 *   2. global `<config>/...`
 *   3. project `.opencode/...` from the filesystem root down to the project
 *
 * `agents/` and `agent/` are searched recursively (`**\/*.md`); `mode/` and
 * `modes/` only scan their top-level `*.md` files and force `mode: primary`.
 * A nested path becomes part of the agent ID (`team/reviewer.md` →
 * `team/reviewer`); a non-empty frontmatter `name` overrides the path-derived ID.
 *
 * Config agents (`agents` records in opencode.json(c)) are applied after the
 * markdown files in config-layer order. A config entry merges over an existing
 * markdown/built-in agent of the same ID (fields present in config win);
 * `disabled: true` marks it disabled.
 */
const MAX_DEPTH = 8;
const MODES = new Set(["primary", "subagent", "all"]);

interface RootSpec {
  root: string;
  scope: Scope;
  recursive: boolean;
  forcedPrimary: boolean;
}

interface FoundAgent {
  pathId: string;
  filePath: string;
  root: string;
  scope: Scope;
  forcedPrimary: boolean;
}

export interface AgentInventory {
  agents: Agent[];
  diagnostics: Diagnostic[];
}

export function buildAgentInventory(
  paths: ResolvedPaths,
  layers: readonly LoadedLayer[] = [],
  options: { globalOnly?: boolean } = {},
): AgentInventory {
  const roots: RootSpec[] = [];
  const addBaseRoots = (base: string, scope: Scope) => {
    roots.push({ root: path.resolve(path.join(base, "agents")), scope, recursive: true, forcedPrimary: false });
    roots.push({ root: path.resolve(path.join(base, "agent")), scope, recursive: true, forcedPrimary: false });
    roots.push({ root: path.resolve(path.join(base, "modes")), scope, recursive: false, forcedPrimary: true });
    roots.push({ root: path.resolve(path.join(base, "mode")), scope, recursive: false, forcedPrimary: true });
  };

  addBaseRoots(paths.systemConfigDir, "system");
  addBaseRoots(paths.configDir, "global");
  if (!options.globalOnly) {
    for (const dir of ancestorDirs(paths.projectDir, "root-first")) {
      addBaseRoots(path.join(dir, ".opencode"), "project");
    }
  }

  const found: FoundAgent[] = [];
  for (const spec of roots) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(spec.root);
    } catch {
      continue;
    }
    if (stat.isDirectory()) scanRoot(spec, found);
  }

  const diagnostics: Diagnostic[] = [];
  const defs = new Map<string, Agent[]>();

  const pushDef = (agent: Agent) => {
    const list = defs.get(agent.id);
    if (list) list.push(agent);
    else defs.set(agent.id, [agent]);
  };

  for (const item of found) {
    let content: string;
    try {
      content = fs.readFileSync(item.filePath, "utf8");
    } catch (error) {
      diagnostics.push({
        level: "warn",
        code: "agent.unreadable",
        message: `Could not read agent file: ${error instanceof Error ? error.message : String(error)}`,
        entity: item.pathId,
        path: item.filePath,
      });
      continue;
    }

    const fm = parseFrontmatter(content);
    const data = fm.data;
    const rawName = typeof data.name === "string" && data.name.trim() !== "" ? data.name.trim() : undefined;
    const id = rawName ?? item.pathId;

    const rawDescription = data.description;
    const description =
      typeof rawDescription === "string" && rawDescription.trim() !== ""
        ? rawDescription.trim().replace(/\s+/g, " ")
        : undefined;

    const rawMode = data.mode;
    const mode = item.forcedPrimary
      ? "primary"
      : typeof rawMode === "string" && rawMode.trim() !== ""
        ? rawMode.trim()
        : "primary";

    const agent: Agent = {
      id,
      pathId: item.pathId,
      name: rawName,
      description,
      mode,
      model: formatModel(data.model),
      hidden: coerceBoolean(data.hidden) === true,
      disabled: coerceBoolean(data.disabled) === true,
      steps: typeof data.steps === "number" ? data.steps : undefined,
      color: typeof data.color === "string" ? data.color : undefined,
      path: item.filePath,
      sourceRoot: item.root,
      scope: item.scope,
      origin: "markdown",
      content,
      body: fm.body,
      frontmatterError: fm.error,
      shadowed: [],
    };
    pushDef(agent);
  }

  // JSON-defined agents from config layers (system → global → project).
  for (const layer of layers) {
    if (!layer.data) continue;
    const rawAgents = layer.data.agents;
    if (rawAgents === undefined) continue;
    if (!isPlainObject(rawAgents)) {
      diagnostics.push({
        level: "warn",
        code: "agent.config.invalid",
        message: `"agents" must be an object keyed by agent ID.`,
        path: layer.path,
      });
      continue;
    }
    for (const [id, raw] of Object.entries(rawAgents)) {
      if (!isPlainObject(raw)) {
        diagnostics.push({
          level: "warn",
          code: "agent.config.invalid",
          message: `Agent "${id}" in "agents" must be an object.`,
          entity: id,
          path: layer.path,
        });
        continue;
      }
      const prev = defs.get(id)?.at(-1);
      const rawDescription = raw.description;
      const description =
        typeof rawDescription === "string" && rawDescription.trim() !== ""
          ? rawDescription.trim().replace(/\s+/g, " ")
          : prev?.description;
      const rawMode = raw.mode;
      const mode =
        typeof rawMode === "string" && rawMode.trim() !== "" ? rawMode.trim() : (prev?.mode ?? "primary");
      const rawHidden = raw.hidden;
      const hidden = typeof rawHidden === "boolean" ? rawHidden : (prev?.hidden ?? false);
      const rawDisabled = raw.disabled;
      const disabled = typeof rawDisabled === "boolean" ? rawDisabled : (prev?.disabled ?? false);
      const rawSteps = raw.steps;
      const steps =
        typeof rawSteps === "number" && Number.isInteger(rawSteps) ? rawSteps : prev?.steps;
      const rawColor = raw.color;
      const color = typeof rawColor === "string" ? rawColor : prev?.color;
      const rawSystem = raw.system;
      const body = typeof rawSystem === "string" ? rawSystem : (prev?.body ?? "");
      const model = formatModel(raw.model) ?? prev?.model;
      const permissions = parsePermissions(raw.permissions) ?? prev?.permissions;

      const agent: Agent = {
        id,
        pathId: prev?.pathId ?? id,
        name: prev?.name,
        description,
        mode,
        model,
        hidden,
        disabled,
        steps,
        color,
        path: layer.path,
        sourceRoot: layer.path,
        scope: layer.scope,
        origin: "config",
        content: JSON.stringify(raw, null, 2),
        body,
        configPath: layer.path,
        ...(permissions ? { permissions } : {}),
        shadowed: [],
      };
      pushDef(agent);
    }
  }

  const agents: Agent[] = [];
  for (const [id, list] of defs) {
    const winner = list[list.length - 1]!;
    winner.shadowed = list.slice(0, -1).map((agent) => ({ path: agent.path, scope: agent.scope }));
    emitDiagnostics(diagnostics, winner, list.length);
    agents.push(winner);
  }

  agents.sort((a, b) => a.id.localeCompare(b.id));
  return { agents, diagnostics };
}

function parsePermissions(raw: unknown): AgentPermissionRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rules: AgentPermissionRule[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    if (typeof item.action !== "string" || typeof item.resource !== "string") continue;
    if (item.effect !== "allow" && item.effect !== "ask" && item.effect !== "deny") continue;
    rules.push({ action: item.action, resource: item.resource, effect: item.effect });
  }
  return rules.length > 0 ? rules : undefined;
}

function scanRoot(spec: RootSpec, out: FoundAgent[]): void {
  const visited = new Set<string>();

  const walk = (dir: string, relParts: string[], depth: number) => {
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const name = entry.name;
      if (name.startsWith(".") || name === "node_modules") continue;
      const full = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (spec.recursive && depth + 1 <= MAX_DEPTH) walk(full, [...relParts, name], depth + 1);
        continue;
      }
      if (!stat.isFile() || !name.toLowerCase().endsWith(".md")) continue;
      if (!spec.recursive && depth > 0) continue;
      const base = name.slice(0, -3);
      out.push({
        pathId: [...relParts, base].join("/"),
        filePath: full,
        root: spec.root,
        scope: spec.scope,
        forcedPrimary: spec.forcedPrimary,
      });
    }
  };

  walk(spec.root, [], 0);
}

function formatModel(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  if (isPlainObject(raw)) {
    const provider = typeof raw.providerID === "string" ? raw.providerID : undefined;
    const model = typeof raw.model === "string" ? raw.model : undefined;
    if (provider && model) {
      const variant = typeof raw.variant === "string" && raw.variant !== "" ? `#${raw.variant}` : "";
      return `${provider}/${model}${variant}`;
    }
  }
  return undefined;
}

function emitDiagnostics(diagnostics: Diagnostic[], agent: Agent, definitionCount: number): void {
  const push = (level: Diagnostic["level"], code: string, message: string, targetPath = agent.path) =>
    diagnostics.push({ level, code, message, entity: agent.id, path: targetPath });

  if (agent.frontmatterError) {
    push("warn", "agent.frontmatter.invalid", `Agent "${agent.id}" has invalid frontmatter: ${agent.frontmatterError}`);
  }
  if (!agent.description) {
    push(
      "warn",
      "agent.description.missing",
      `Agent "${agent.id}" has no description; subagents need one for the model to choose them.`,
    );
  }
  if (!MODES.has(agent.mode)) {
    push("warn", "agent.mode.invalid", `Agent "${agent.id}" has mode "${agent.mode}" (expected primary, subagent or all).`);
  }
  if (definitionCount > 1) {
    push(
      "info",
      "agent.shadowed",
      `Agent "${agent.id}" is defined in ${definitionCount} places; ${agent.path} takes precedence over ${agent.shadowed
        .map((shadow) => shadow.path)
        .join(", ")}.`,
    );
  }
  if (agent.hidden) {
    push("info", "agent.hidden", `Agent "${agent.id}" is hidden from listings (hidden: true).`);
  }
  if (agent.disabled) {
    push("info", "agent.disabled", `Agent "${agent.id}" is disabled (disabled: true).`);
  }
}
