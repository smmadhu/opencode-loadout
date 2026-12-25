import fs from "node:fs";
import path from "node:path";

import { coerceBoolean, parseFrontmatter } from "./frontmatter.ts";
import { isPlainObject } from "./jsonc.ts";
import { ancestorDirs, type ResolvedPaths } from "./paths.ts";
import type { Command, Diagnostic, LoadedLayer, RuntimeCommand, Scope } from "./types.ts";

/**
 * Slash command inventory.
 *
 * Markdown commands live under `command/` and `commands/` (`**\/*.md`) in the
 * system, global and project `.opencode` directories. Config commands come
 * from the `commands` record in each config layer. Runtime commands from the
 * running service are merged in so built-in/plugin commands are visible too.
 */
export interface CommandInventory {
  commands: Command[];
  diagnostics: Diagnostic[];
}

interface RootSpec {
  root: string;
  scope: Scope;
}

interface FoundCommand {
  name: string;
  filePath: string;
  root: string;
  scope: Scope;
}

function scanCommands(root: string, out: FoundCommand[], scope: Scope): void {
  const visited = new Set<string>();
  const walk = (dir: string, relParts: string[]) => {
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
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(full, [...relParts, entry.name]);
      } else if (stat.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        const base = entry.name.slice(0, -3);
        out.push({ name: [...relParts, base].join("/"), filePath: full, root, scope });
      }
    }
  };
  walk(root, []);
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

export function buildCommandInventory(
  paths: ResolvedPaths,
  layers: readonly LoadedLayer[],
  runtimeCommands?: readonly RuntimeCommand[],
): CommandInventory {
  const diagnostics: Diagnostic[] = [];
  const roots: RootSpec[] = [];
  const addRoots = (base: string, scope: Scope) => {
    roots.push({ root: path.resolve(path.join(base, "command")), scope });
    roots.push({ root: path.resolve(path.join(base, "commands")), scope });
  };
  addRoots(paths.systemConfigDir, "system");
  addRoots(paths.configDir, "global");
  for (const dir of ancestorDirs(paths.projectDir, "root-first")) {
    addRoots(path.join(dir, ".opencode"), "project");
  }

  const found: FoundCommand[] = [];
  for (const spec of roots) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(spec.root);
    } catch {
      continue;
    }
    if (stat.isDirectory()) scanCommands(spec.root, found, spec.scope);
  }

  const defs = new Map<string, Command[]>();
  const pushDef = (command: Command) => {
    const list = defs.get(command.name);
    if (list) list.push(command);
    else defs.set(command.name, [command]);
  };

  for (const item of found) {
    let content: string;
    try {
      content = fs.readFileSync(item.filePath, "utf8");
    } catch (error) {
      diagnostics.push({
        level: "warn",
        code: "command.unreadable",
        message: `Could not read command file: ${error instanceof Error ? error.message : String(error)}`,
        entity: item.name,
        path: item.filePath,
      });
      continue;
    }
    const fm = parseFrontmatter(content);
    const data = fm.data;
    const description =
      typeof data.description === "string" && data.description.trim() !== ""
        ? data.description.trim().replace(/\s+/g, " ")
        : undefined;
    pushDef({
      name: item.name,
      description,
      template: fm.body.trim(),
      agent: typeof data.agent === "string" && data.agent.trim() !== "" ? data.agent.trim() : undefined,
      model: formatModel(data.model),
      subagent: coerceBoolean(data.subagent),
      subtask: coerceBoolean(data.subtask),
      origin: "markdown",
      path: item.filePath,
      scope: item.scope,
      content,
      runtimeLoaded: false,
      frontmatterError: fm.error,
      shadowed: [],
    });
  }

  // Config-defined commands, in config layer order (higher precedence last).
  for (const layer of layers) {
    if (!layer.data) continue;
    const rawCommands = layer.data.commands;
    if (rawCommands === undefined) continue;
    if (!isPlainObject(rawCommands)) {
      diagnostics.push({
        level: "warn",
        code: "command.config.invalid",
        message: `"commands" must be an object keyed by command name.`,
        path: layer.path,
      });
      continue;
    }
    for (const [name, raw] of Object.entries(rawCommands)) {
      if (!isPlainObject(raw)) {
        diagnostics.push({
          level: "warn",
          code: "command.config.invalid",
          message: `Command "${name}" must be an object with a "template" string.`,
          entity: name,
          path: layer.path,
        });
        continue;
      }
      if (typeof raw.template !== "string") {
        diagnostics.push({
          level: "warn",
          code: "command.config.invalid",
          message: `Command "${name}" is missing a "template" string.`,
          entity: name,
          path: layer.path,
        });
        continue;
      }
      pushDef({
        name,
        description:
          typeof raw.description === "string" && raw.description.trim() !== ""
            ? raw.description.trim().replace(/\s+/g, " ")
            : undefined,
        template: raw.template,
        agent: typeof raw.agent === "string" && raw.agent.trim() !== "" ? raw.agent.trim() : undefined,
        model: formatModel(raw.model),
        subagent: typeof raw.subagent === "boolean" ? raw.subagent : undefined,
        subtask: typeof raw.subtask === "boolean" ? raw.subtask : undefined,
        origin: "config",
        path: layer.path,
        scope: layer.scope,
        content: raw.template,
        runtimeLoaded: false,
        shadowed: [],
      });
    }
  }

  const runtimeAvailable = runtimeCommands !== undefined;
  const runtimeMap = new Map((runtimeCommands ?? []).map((command) => [command.name, command]));
  const commands: Command[] = [];

  for (const [name, list] of defs) {
    const winner = list[list.length - 1]!;
    winner.shadowed = list.slice(0, -1).map((command) => ({
      path: command.path ?? "",
      scope: command.scope ?? "system",
    }));
    const runtime = runtimeMap.get(name);
    winner.runtimeLoaded = runtime !== undefined;
    if (!winner.description && runtime?.description) winner.description = runtime.description;

    if (winner.frontmatterError) {
      diagnostics.push({
        level: "warn",
        code: "command.frontmatter.invalid",
        message: `Command "${name}" has invalid frontmatter: ${winner.frontmatterError}`,
        entity: name,
        path: winner.path,
      });
    }
    if (list.length > 1) {
      diagnostics.push({
        level: "info",
        code: "command.shadowed",
        message: `Command "${name}" is defined in ${list.length} places; ${winner.path} takes precedence over ${winner.shadowed
          .map((shadow) => shadow.path)
          .join(", ")}.`,
        entity: name,
        path: winner.path,
      });
    }
    if (runtimeAvailable && !winner.runtimeLoaded) {
      diagnostics.push({
        level: "warn",
        code: "command.runtime.missing",
        message: `Command "${name}" is defined on disk (${winner.path}) but was not reported by the running service.`,
        entity: name,
        path: winner.path,
      });
    }
    commands.push(winner);
  }

  for (const runtime of runtimeCommands ?? []) {
    if (defs.has(runtime.name)) continue;
    commands.push({
      name: runtime.name,
      description: runtime.description,
      template: "",
      origin: "runtime",
      runtimeLoaded: true,
      shadowed: [],
    });
  }

  commands.sort((a, b) => a.name.localeCompare(b.name));
  return { commands, diagnostics };
}
