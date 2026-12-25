import fs from "node:fs";
import path from "node:path";

import { coerceBoolean, parseFrontmatter } from "./frontmatter.ts";
import { isPlainObject } from "./jsonc.ts";
import { ancestorDirs, type ResolvedPaths } from "./paths.ts";
import type { Diagnostic, LoadedLayer, Scope, Skill } from "./types.ts";

/**
 * Skill discovery following OpenCode V2's documented rules.
 *
 * Sources are registered low to high precedence:
 *   1. built-in skills (served by the runtime, not on disk — not scanned here)
 *   2. `.claude/skills` (global, then project ancestors root → cwd)
 *   3. `.agents/skills` (global, then project ancestors root → cwd)
 *   4. `~/.config/opencode/skills`
 *   5. project `.opencode/skills` (ancestors root → cwd)
 *   6. `skills` entries in config files (in config priority and array order)
 *
 * Within a source root: root-level `*.md` files are flat skills; a directory
 * containing `SKILL.md` is one skill and is not searched further; hidden
 * entries and `node_modules` are skipped; search stops six directory levels
 * below the source root.
 */
const MAX_DEPTH = 6;
const PORTABLE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface SkillInventory {
  skills: Skill[];
  diagnostics: Diagnostic[];
  /** HTTP catalog URLs declared in config (not fetched). */
  catalogs: string[];
}

interface RootSpec {
  root: string;
  scope: Scope;
  origin: Skill["origin"];
  /** Config file that declared this root, when it came from a `skills` array. */
  declaredIn?: string;
  /** Original text of the config entry, for diagnostics. */
  entry?: string;
}

interface FoundSkill {
  id: string;
  filePath: string;
  format: Skill["format"];
  root: string;
  scope: Scope;
  origin: Skill["origin"];
}

interface SkillRule {
  resource: string;
  effect: "allow" | "ask" | "deny";
}

export interface SkillOptions {
  /** Only scan system + global sources. */
  globalOnly?: boolean;
}

export function buildSkillInventory(
  paths: ResolvedPaths,
  layers: LoadedLayer[],
  options: SkillOptions = {},
): SkillInventory {
  const diagnostics: Diagnostic[] = [];
  const catalogs: string[] = [];
  const roots: RootSpec[] = [];
  const seenDefaultRoots = new Set<string>();

  const addRoot = (
    root: string,
    scope: Scope,
    origin: Skill["origin"],
    extra: { dedupe: boolean; declaredIn?: string; entry?: string },
  ) => {
    const resolved = path.resolve(root);
    if (extra.dedupe) {
      if (seenDefaultRoots.has(resolved)) return;
      seenDefaultRoots.add(resolved);
    }
    roots.push({ root: resolved, scope, origin, declaredIn: extra.declaredIn, entry: extra.entry });
  };

  addRoot(path.join(paths.systemConfigDir, "skills"), "system", "opencode", { dedupe: true });
  addRoot(path.join(paths.homeDir, ".claude", "skills"), "global", "claude", { dedupe: true });
  if (!options.globalOnly) {
    for (const dir of ancestorDirs(paths.projectDir, "root-first")) {
      addRoot(path.join(dir, ".claude", "skills"), "project", "claude", { dedupe: true });
    }
  }
  addRoot(path.join(paths.homeDir, ".agents", "skills"), "global", "agents", { dedupe: true });
  if (!options.globalOnly) {
    for (const dir of ancestorDirs(paths.projectDir, "root-first")) {
      addRoot(path.join(dir, ".agents", "skills"), "project", "agents", { dedupe: true });
    }
  }
  addRoot(path.join(paths.configDir, "skills"), "global", "opencode", { dedupe: true });
  if (!options.globalOnly) {
    for (const dir of ancestorDirs(paths.projectDir, "root-first")) {
      addRoot(path.join(dir, ".opencode", "skills"), "project", "opencode", { dedupe: true });
    }
  }

  // Explicit `skills` arrays from every config layer, in priority and array order.
  for (const layer of layers) {
    const entries = layer.data?.skills;
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) {
      diagnostics.push({
        level: "warn",
        code: "skill.config.invalid",
        message: `"skills" must be an array of paths or URLs.`,
        path: layer.path,
      });
      continue;
    }
    for (const entry of entries) {
      if (typeof entry !== "string") {
        diagnostics.push({
          level: "warn",
          code: "skill.config.invalid",
          message: `"skills" entries must be strings (got ${JSON.stringify(entry)}).`,
          path: layer.path,
        });
        continue;
      }
      const spec = entry.trim();
      if (spec === "") continue;

      if (/^https?:\/\//i.test(spec)) {
        catalogs.push(spec);
        diagnostics.push({
          level: "info",
          code: "skill.catalog.skipped",
          message: `HTTP skills catalog not inspected offline: ${spec}`,
          path: layer.path,
        });
        continue;
      }

      let resolved: string;
      if (spec === "~") resolved = paths.homeDir;
      else if (spec.startsWith("~/")) resolved = path.join(paths.homeDir, spec.slice(2));
      else if (path.isAbsolute(spec)) resolved = spec;
      else resolved = path.resolve(paths.projectDir, spec); // relative to the active working directory

      addRoot(resolved, layer.scope, "config", { dedupe: false, declaredIn: layer.path, entry: spec });
    }
  }

  // Scan every source root.
  const found: FoundSkill[] = [];
  for (const spec of roots) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(spec.root);
    } catch {
      if (spec.declaredIn) {
        diagnostics.push({
          level: "warn",
          code: "skill.source.missing",
          message: `Skills source "${spec.entry ?? spec.root}" does not exist (declared in ${spec.declaredIn}).`,
          path: spec.declaredIn,
        });
      }
      continue;
    }

    if (stat.isFile()) {
      const base = path.basename(spec.root);
      if (spec.declaredIn && base.toLowerCase().endsWith(".md") && base.toLowerCase() !== "skill.md") {
        found.push({
          id: base.slice(0, -3),
          filePath: spec.root,
          format: "flat",
          root: path.dirname(spec.root),
          scope: spec.scope,
          origin: spec.origin,
        });
      }
      continue;
    }
    if (stat.isDirectory()) scanRoot(spec, found);
  }

  // Group definitions by ID; later registration wins.
  const defs = new Map<string, Skill[]>();
  for (const item of found) {
    let content: string;
    try {
      content = fs.readFileSync(item.filePath, "utf8");
    } catch (error) {
      diagnostics.push({
        level: "warn",
        code: "skill.unreadable",
        message: `Could not read skill file: ${error instanceof Error ? error.message : String(error)}`,
        entity: item.id,
        path: item.filePath,
      });
      continue;
    }
    const skill = describeSkill(item, content);
    const list = defs.get(item.id);
    if (list) list.push(skill);
    else defs.set(item.id, [skill]);
  }

  const rules = collectSkillRules(layers);
  const skills: Skill[] = [];

  for (const [id, list] of defs) {
    const winner = list[list.length - 1]!;
    winner.shadowed = list.slice(0, -1).map((skill) => ({
      path: skill.path,
      name: skill.name,
      scope: skill.scope,
    }));

    let matched: SkillRule | undefined;
    for (const rule of rules) {
      if (wildcardMatch(rule.resource, id)) matched = rule;
    }
    if (matched) {
      winner.permission = {
        effect: matched.effect,
        rule: { resource: matched.resource, effect: matched.effect },
      };
    }
    winner.hiddenFromModel = !winner.autoinvoke || winner.permission.effect === "deny";

    emitSkillDiagnostics(diagnostics, winner, list.length);
    skills.push(winner);
  }

  skills.sort((a, b) => a.id.localeCompare(b.id));
  return { skills, diagnostics, catalogs };
}

function scanRoot(spec: RootSpec, out: FoundSkill[]): void {
  // Follow symlinks, but never visit the same real directory twice.
  const visited = new Set<string>();

  const walk = (dir: string, depth: number) => {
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
        const childDepth = depth + 1;
        if (childDepth > MAX_DEPTH) continue;

        const skillFile = path.join(full, "SKILL.md");
        let hasSkillFile = false;
        try {
          hasSkillFile = fs.statSync(skillFile).isFile();
        } catch {
          hasSkillFile = false;
        }

        if (hasSkillFile) {
          // A directory with SKILL.md is one skill; do not search inside it.
          out.push({
            id: name,
            filePath: skillFile,
            format: "dir",
            root: spec.root,
            scope: spec.scope,
            origin: spec.origin,
          });
        } else {
          walk(full, childDepth);
        }
      } else if (stat.isFile() && depth === 0 && name.endsWith(".md") && name !== "SKILL.md") {
        out.push({
          id: name.slice(0, -3),
          filePath: full,
          format: "flat",
          root: spec.root,
          scope: spec.scope,
          origin: spec.origin,
        });
      }
    }
  };

  walk(spec.root, 0);
}

function describeSkill(item: FoundSkill, content: string): Skill {
  const fm = parseFrontmatter(content);

  const rawName = fm.data.name;
  const name = typeof rawName === "string" && rawName.trim() !== "" ? rawName.trim() : item.id;

  const rawDescription = fm.data.description;
  let description: string | undefined;
  if (typeof rawDescription === "string" && rawDescription.trim() !== "") {
    description = rawDescription.trim().replace(/\s+/g, " ");
  } else if (typeof rawDescription === "number" || typeof rawDescription === "boolean") {
    description = String(rawDescription);
  }

  const disableModelInvocation = coerceBoolean(fm.data["disable-model-invocation"]);
  // `metadata.opencode/autoinvoke` wins over `disable-model-invocation`.
  const autoinvoke = resolveAutoinvoke(fm.data);

  return {
    id: item.id,
    name,
    description,
    path: item.filePath,
    sourceRoot: item.root,
    scope: item.scope,
    origin: item.origin,
    format: item.format,
    autoinvoke,
    disableModelInvocation,
    hiddenFromModel: !autoinvoke,
    permission: { effect: "allow" },
    shadowed: [],
    frontmatterError: fm.error,
    content,
  };
}

/** Effective autoinvoke flag from parsed frontmatter data. */
export function resolveAutoinvoke(data: Record<string, unknown>): boolean {
  const disableModelInvocation = coerceBoolean(data["disable-model-invocation"]);
  const metadataAutoinvoke = readMetadataAutoinvoke(data);
  // `metadata.opencode/autoinvoke` wins over `disable-model-invocation`.
  return metadataAutoinvoke !== undefined ? metadataAutoinvoke : disableModelInvocation === true ? false : true;
}

function readMetadataAutoinvoke(data: Record<string, unknown>): boolean | undefined {
  const metadata = data.metadata;
  if (!isPlainObject(metadata)) return undefined;

  if ("opencode/autoinvoke" in metadata) {
    const value = coerceBoolean(metadata["opencode/autoinvoke"]);
    if (value !== undefined) return value;
  }
  if (isPlainObject(metadata.opencode) && "autoinvoke" in metadata.opencode) {
    const value = coerceBoolean(metadata.opencode.autoinvoke);
    if (value !== undefined) return value;
  }
  return undefined;
}

function collectSkillRules(layers: LoadedLayer[]): SkillRule[] {
  const rules: SkillRule[] = [];
  for (const layer of layers) {
    const permissions = layer.data?.permissions;
    if (!Array.isArray(permissions)) continue;
    for (const item of permissions) {
      if (!isPlainObject(item) || item.action !== "skill") continue;
      if (typeof item.resource !== "string") continue;
      if (item.effect !== "allow" && item.effect !== "ask" && item.effect !== "deny") continue;
      rules.push({ resource: item.resource, effect: item.effect });
    }
  }
  return rules;
}

/** Glob match where `*` matches any run of characters. */
function wildcardMatch(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return pattern === value;
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`).test(value);
}

function emitSkillDiagnostics(diagnostics: Diagnostic[], skill: Skill, definitionCount: number): void {
  const push = (level: Diagnostic["level"], code: string, message: string, path = skill.path) =>
    diagnostics.push({ level, code, message, entity: skill.id, path });

  if (skill.frontmatterError) {
    push("warn", "skill.frontmatter.invalid", `Skill "${skill.id}" has invalid frontmatter: ${skill.frontmatterError}`);
  }
  if (!skill.description) {
    push(
      "warn",
      "skill.description.missing",
      `Skill "${skill.id}" has no description and will not be advertised to the model.`,
    );
  }
  if (!PORTABLE_ID.test(skill.id) || skill.id.length > 64) {
    push(
      "info",
      "skill.id.nonportable",
      `Skill ID "${skill.id}" does not follow the portable lowercase-kebab-case recommendation.`,
    );
  }
  if (definitionCount > 1) {
    push(
      "info",
      "skill.shadowed",
      `Skill "${skill.id}" is defined in ${definitionCount} places; ${skill.path} takes precedence over ${skill.shadowed
        .map((shadow) => shadow.path)
        .join(", ")}.`,
    );
  }
  if (skill.permission.effect === "deny") {
    push(
      "warn",
      "skill.permission.denied",
      `Skill "${skill.id}" is hidden and cannot be loaded: permission rule action=skill resource=${skill.permission.rule?.resource} effect=deny matches it.`,
    );
  } else if (skill.permission.effect === "ask") {
    push(
      "info",
      "skill.permission.ask",
      `Skill "${skill.id}" asks for approval before loading (permission rule resource=${skill.permission.rule?.resource} effect=ask).`,
    );
  }
  if (!skill.autoinvoke && skill.permission.effect !== "deny") {
    push(
      "info",
      "skill.autoinvoke.off",
      `Skill "${skill.id}" is hidden from the model's available list (autoinvoke: false); it stays loadable explicitly by ID.`,
    );
  }
}
