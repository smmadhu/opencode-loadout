#!/usr/bin/env bun
import fs from "node:fs";

import { BackupError, listBackups, restoreBackup } from "../core/backups.ts";
import {
  EditError,
  addMcpServer,
  addSkill,
  editMcpServer,
  editSkill,
  mcpDefinitionFromInput,
  readMcpServerDefinition,
  removeMcpServer,
  removeSkill,
  setMcpDisabled,
  type EditResult,
  type EditScope,
} from "../core/edit.ts";
import { isPlainObject } from "../core/jsonc.ts";
import { discoverLayers } from "../core/config.ts";
import { resolvePaths } from "../core/paths.ts";
import { collectPolicies } from "../core/policy.ts";
import { buildReport, loadReport } from "../core/report.ts";
import { evaluateToolAccess } from "../core/tools.ts";
import { fetchMcpTools } from "../core/runtime.ts";
import type { Report, RuntimeInfo } from "../core/types.ts";
import { makeStyle, renderDoctor, renderList, type Style } from "./render.ts";

class UsageError extends Error {}

type Topic = "all" | "mcp" | "skills" | "agents" | "plugins" | "commands" | "projects";
type McpAction = "add" | "edit" | "remove" | "enable" | "disable";
type SkillAction = "add" | "edit" | "remove";

interface CommonFlags {
  json: boolean;
  offline: boolean;
  globalOnly: boolean;
  strict: boolean;
  noColor: boolean;
  showInfo: boolean;
  dryRun: boolean;
  projectDir?: string;
}

interface McpOptions {
  url?: string;
  env: Array<[string, string]>;
  headers: Array<[string, string]>;
  disable: boolean;
  enable: boolean;
  force: boolean;
  trailing: string[];
}

interface SkillOptions {
  name?: string;
  description?: string;
  body?: string;
  disable: boolean;
  enable: boolean;
}

type Parsed =
  | { command: "list"; topic: Topic; flags: CommonFlags }
  | { command: "doctor"; flags: CommonFlags }
  | { command: "tools"; server?: string; flags: CommonFlags }
  | { command: "backups"; action: "list" | "restore" | "undo"; id?: string; flags: CommonFlags }
  | { command: "help" }
  | { command: "version" }
  | { command: "mcp"; action: McpAction; name: string; flags: CommonFlags; opts: McpOptions }
  | { command: "skill"; action: SkillAction; id: string; flags: CommonFlags; opts: SkillOptions };

const HELP = `opencode-loadout — one place to see and manage OpenCode MCP servers, skills and config health

Usage
  loadout [list] [all|mcp|skills|agents|plugins|commands|projects]
                                    Show loadout inventory (default: all)
  loadout plugins                   Shortcut for "loadout list plugins"
  loadout commands                  Shortcut for "loadout list commands"
  loadout projects                  Cross-project overrides, additions and duplicates
  loadout doctor                    Check config, MCP servers and skills for problems
  loadout tools [server]            List tools exposed by connected MCP servers
  loadout backups [list]            List saved edit backups (newest first)
  loadout backups restore [id]      Restore a backup (default: newest), previewed as a diff
  loadout backups undo              Restore the newest backup (undo last change)
  loadout mcp add <name> [options] [-- <command...>]
  loadout mcp edit <name> [options]
  loadout mcp remove <name> [--global]
  loadout mcp enable|disable <name> [--global]
  loadout skill add <id> --description <text> [options]
  loadout skill edit <id> [options]
  loadout skill remove <id>
  loadout help                      Show this help

MCP options
  --url <url>            Remote server URL (or pass -- <command...> for a local server)
  --env KEY=VALUE        Environment entry (repeatable; use {env:NAME} for secrets)
  --header KEY=VALUE     HTTP header for remote servers (repeatable)
  --disable | --enable   Add disabled / toggle disabled state when editing
  --force                Allow mcp add to replace an existing server
  --global               Write to the global config (mcp add defaults to project config)

Skill options
  --name <text>          Display name
  --description <text>   Description shown to the model (required for skill add)
  --body <text>          Markdown body for a new skill
  --disable | --enable   Toggle model autoinvoke (metadata.opencode/autoinvoke)

Common options
  --project <dir>        Project directory to inspect/edit (default: current directory)
  --global               list/doctor: only inspect global scope
  --dry-run              Preview changes and diffs without writing anything
  --json                 Machine-readable output
  --offline              Do not contact the running OpenCode service
  --strict               doctor: treat warnings as failures (exit code 1)
  --all                  doctor: also show info-level diagnostics in human output
  --no-color             Disable ANSI colors
  -h, --help             Show help
  -v, --version          Show version

Edits create a backup before changing config files and SKILL.md files, preserve comments
and unrelated settings, and apply live in OpenCode (no restart needed).

Examples
  loadout                                  # inventory for the current project
  loadout list mcp --json                  # MCP servers only, as JSON
  loadout list plugins                     # active/failed plugins with source
  loadout list commands                    # commands (disk + runtime)
  loadout projects                         # which projects override global definitions
  loadout doctor --strict --offline        # CI-friendly config check
  loadout tools                            # tools exposed by connected MCP servers
  loadout tools rea --json                 # one server's tools, as JSON
  loadout backups                          # list saved backups
  loadout backups restore --dry-run        # preview restoring the newest backup
  loadout backups undo                     # restore the newest backup
  loadout mcp add context7 --global --url https://mcp.context7.com/mcp
  loadout mcp add local -- npx -y @modelcontextprotocol/server-everything
  loadout mcp disable rea --dry-run        # preview the change
  loadout mcp edit rea --env LOG_LEVEL=debug
  loadout skill add release --description "Prepare release notes"
  loadout skill edit release --disable     # hide from model, still loadable by ID
  loadout skill remove release --dry-run
`;

function packageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function parseKeyValue(flag: string, raw: string): [string, string] {
  const equals = raw.indexOf("=");
  if (equals <= 0) throw new UsageError(`${flag} expects KEY=VALUE (got "${raw}")`);
  return [raw.slice(0, equals), raw.slice(equals + 1)];
}

function parseArgs(argv: string[]): Parsed {
  let json = false;
  let offline = false;
  let globalOnly = false;
  let strict = false;
  let noColor = false;
  let showInfo = false;
  let dryRun = false;
  let force = false;
  let disable = false;
  let enable = false;
  let help = false;
  let version = false;
  let projectDir: string | undefined;
  let url: string | undefined;
  let nameOpt: string | undefined;
  let descriptionOpt: string | undefined;
  let bodyOpt: string | undefined;
  const env: Array<[string, string]> = [];
  const headers: Array<[string, string]> = [];
  const positionals: string[] = [];
  let trailing: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      trailing = argv.slice(i + 1);
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }

    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals !== -1 ? arg.slice(0, equals) : arg;
    const inline = equals !== -1 ? arg.slice(equals + 1) : undefined;
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`${flag} requires a value`);
      i += 1;
      return next;
    };

    switch (flag) {
      case "--json":
        json = true;
        break;
      case "--offline":
        offline = true;
        break;
      case "--global":
        globalOnly = true;
        break;
      case "--strict":
        strict = true;
        break;
      case "--all":
        showInfo = true;
        break;
      case "--no-color":
        noColor = true;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--force":
        force = true;
        break;
      case "--disable":
      case "--disabled":
        disable = true;
        break;
      case "--enable":
        enable = true;
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      case "--version":
      case "-v":
        version = true;
        break;
      case "--project":
        projectDir = value();
        break;
      case "--url":
        url = value();
        break;
      case "--name":
        nameOpt = value();
        break;
      case "--description":
        descriptionOpt = value();
        break;
      case "--body":
        bodyOpt = value();
        break;
      case "--env":
        env.push(parseKeyValue("--env", value()));
        break;
      case "--header":
        headers.push(parseKeyValue("--header", value()));
        break;
      default:
        throw new UsageError(`unknown option "${flag}"`);
    }
  }

  const flags: CommonFlags = { json, offline, globalOnly, strict, noColor, showInfo, dryRun, projectDir };

  if (help) return { command: "help" };
  if (version) return { command: "version" };

  const [cmd, ...rest] = positionals;
  if (cmd === undefined) return { command: "list", topic: "all", flags };
  if (cmd === "help") return { command: "help" };

  if (cmd === "list") {
    const [topicArg, ...extra] = rest;
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    const topic = topicArg ?? "all";
    if (
      topic !== "all" &&
      topic !== "mcp" &&
      topic !== "skills" &&
      topic !== "agents" &&
      topic !== "plugins" &&
      topic !== "commands" &&
      topic !== "projects"
    ) {
      throw new UsageError(
        `unknown list topic "${topic}" (expected all, mcp, skills, agents, plugins, commands or projects)`,
      );
    }
    return { command: "list", topic, flags };
  }

  if (cmd === "plugins" || cmd === "commands" || cmd === "projects") {
    if (rest.length > 0) throw new UsageError(`unexpected argument "${rest[0]}"`);
    if (
      url !== undefined ||
      env.length > 0 ||
      headers.length > 0 ||
      nameOpt !== undefined ||
      descriptionOpt !== undefined ||
      bodyOpt !== undefined ||
      trailing.length > 0 ||
      force ||
      disable ||
      enable
    ) {
      throw new UsageError("MCP/skill edit options are not valid here");
    }
    return { command: "list", topic: cmd, flags };
  }

  if (cmd === "doctor") {
    if (rest.length > 0) throw new UsageError(`unexpected argument "${rest[0]}"`);
    return { command: "doctor", flags };
  }

  if (cmd === "tools") {
    const [server, ...extra] = rest;
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (
      url !== undefined ||
      env.length > 0 ||
      headers.length > 0 ||
      nameOpt !== undefined ||
      descriptionOpt !== undefined ||
      bodyOpt !== undefined ||
      trailing.length > 0 ||
      force ||
      disable ||
      enable
    ) {
      throw new UsageError("MCP/skill edit options are not valid for tools");
    }
    return { command: "tools", ...(server ? { server } : {}), flags };
  }

  if (cmd === "backups") {
    const [actionArg, idArg, ...extra] = rest;
    const action = actionArg ?? "list";
    if (action !== "list" && action !== "restore" && action !== "undo") {
      throw new UsageError(`unknown backups action "${action}" (expected list, restore or undo)`);
    }
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (action === "list" && idArg) throw new UsageError(`unexpected argument "${idArg}"`);
    if (action === "undo" && idArg) {
      throw new UsageError("backups undo does not take a backup id; use backups restore <id>");
    }
    if (
      url !== undefined ||
      env.length > 0 ||
      headers.length > 0 ||
      nameOpt !== undefined ||
      descriptionOpt !== undefined ||
      bodyOpt !== undefined ||
      trailing.length > 0 ||
      force ||
      disable ||
      enable
    ) {
      throw new UsageError("MCP/skill edit options are not valid for backups");
    }
    return { command: "backups", action, ...(idArg ? { id: idArg } : {}), flags };
  }

  if (cmd === "mcp") {
    const [action, name, ...extra] = rest;
    if (action !== "add" && action !== "edit" && action !== "remove" && action !== "enable" && action !== "disable") {
      throw new UsageError(`unknown mcp action "${action ?? ""}" (expected add, edit, remove, enable or disable)`);
    }
    if (!name) throw new UsageError(`loadout mcp ${action} requires a server name`);
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (enable && disable) throw new UsageError("--enable and --disable cannot be combined");
    if (trailing.length > 0 && action !== "add" && action !== "edit") {
      throw new UsageError(`-- command arguments are only valid for mcp add and mcp edit`);
    }
    if (nameOpt !== undefined || descriptionOpt !== undefined || bodyOpt !== undefined) {
      throw new UsageError("--name, --description and --body are only valid for skill commands");
    }
    return {
      command: "mcp",
      action,
      name,
      flags,
      opts: { url, env, headers, disable, enable, force, trailing },
    };
  }

  if (cmd === "skill") {
    const [action, id, ...extra] = rest;
    if (action !== "add" && action !== "edit" && action !== "remove") {
      throw new UsageError(`unknown skill action "${action ?? ""}" (expected add, edit or remove)`);
    }
    if (!id) throw new UsageError(`loadout skill ${action} requires a skill ID`);
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (enable && disable) throw new UsageError("--enable and --disable cannot be combined");
    if (trailing.length > 0) throw new UsageError("unexpected command arguments after --");
    if (url !== undefined || env.length > 0 || headers.length > 0 || force) {
      throw new UsageError("MCP options (--url, --env, --header, --force) are not valid for skill commands");
    }
    return {
      command: "skill",
      action,
      id,
      flags,
      opts: { name: nameOpt, description: descriptionOpt, body: bodyOpt, disable, enable },
    };
  }

  throw new UsageError(`unknown command "${cmd}"`);
}

function colorEnabled(flags: CommonFlags): boolean {
  if (flags.noColor) return false;
  const force = process.env.FORCE_COLOR;
  if (force !== undefined && force !== "0") return true;
  if (process.env.NO_COLOR !== undefined) return false;
  return Boolean(process.stdout.isTTY);
}

function runtimeJson(runtime: RuntimeInfo) {
  return {
    available: runtime.available,
    ...(runtime.reason ? { reason: runtime.reason } : {}),
    ...(runtime.url ? { url: runtime.url } : {}),
    ...(runtime.location ? { location: runtime.location } : {}),
    servers: runtime.servers,
    skillCount: runtime.skillsLoaded ? runtime.skills.length : null,
  };
}

function listJson(report: Report, topic: Topic) {
  const base: Record<string, unknown> = {
    project: report.projectDir,
    generatedAt: report.generatedAt,
    config: { layers: report.layers },
    runtime: runtimeJson(report.runtime),
  };
  if (topic === "all" || topic === "mcp") base.mcp = report.mcp;
  if (topic === "all" || topic === "skills") base.skills = report.skills;
  if (topic === "all" || topic === "agents") base.agents = report.agents;
  if (topic === "all" || topic === "plugins") base.plugins = report.plugins;
  if (topic === "all" || topic === "commands") base.commands = report.commands;
  if (topic === "all" || topic === "projects") {
    base.projects = report.crossProject.projects;
    base.global = report.crossProject.global;
    base.duplicates = report.crossProject.duplicates;
  }
  return base;
}

function doctorJson(report: Report) {
  return {
    project: report.projectDir,
    generatedAt: report.generatedAt,
    config: { layers: report.layers },
    runtime: runtimeJson(report.runtime),
    diagnostics: report.diagnostics,
    summary: report.summary,
  };
}

function normalizeNamespace(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function pairsToRecord(pairs: Array<[string, string]>): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [key, value] of pairs) record[key] = value;
  return record;
}

function printEditResult(result: EditResult, flags: CommonFlags, style: Style): void {
  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify(
        { ok: true, dryRun: flags.dryRun, summary: result.summary, changes: result.changes, warnings: result.warnings },
        null,
        2,
      )}\n`,
    );
    return;
  }

  const lines: string[] = [style.bold(result.summary)];
  for (const change of result.changes) {
    if (!change.changed) {
      lines.push("  " + style.dim(`no changes in ${change.file}`));
      continue;
    }
    lines.push(`  ${style.dim("file")} ${change.file}${change.created ? style.dim(" (new)") : ""}`);
    for (const diffLine of change.diff) {
      if (diffLine.startsWith("+ ")) lines.push(style.green(diffLine));
      else if (diffLine.startsWith("- ")) lines.push(style.red(diffLine));
      else lines.push(style.dim(diffLine));
    }
    if (change.backupPath) lines.push(`  ${style.dim("backup")} ${change.backupPath}`);
  }
  for (const warning of result.warnings) lines.push(`${style.yellow("!")} ${warning}`);
  if (flags.dryRun) lines.push("", style.dim("dry run — nothing was written"));
  process.stdout.write(lines.join("\n") + "\n");
}

function runMcpCommand(
  parsed: Extract<Parsed, { command: "mcp" }>,
  style: Style,
): number {
  const base = { projectDir: parsed.flags.projectDir, dryRun: parsed.flags.dryRun };
  const scope: EditScope | undefined = parsed.flags.globalOnly ? "global" : undefined;

  if (parsed.action === "add") {
    if (parsed.opts.url !== undefined && parsed.opts.trailing.length > 0) {
      throw new UsageError("use either --url <url> (remote) or -- <command...> (local), not both");
    }
    if (parsed.opts.url === undefined && parsed.opts.trailing.length === 0) {
      throw new UsageError("mcp add requires --url <url> or -- <command...>");
    }
    if (parsed.opts.enable) throw new UsageError("--enable is only valid for mcp edit / enable");
    const definition = mcpDefinitionFromInput({
      type: parsed.opts.url !== undefined ? "remote" : "local",
      url: parsed.opts.url,
      command: parsed.opts.trailing.length > 0 ? parsed.opts.trailing : undefined,
      environment: pairsToRecord(parsed.opts.env),
      headers: pairsToRecord(parsed.opts.headers),
      disabled: parsed.opts.disable ? true : undefined,
    });
    const result = addMcpServer({
      ...base,
      name: parsed.name,
      scope: scope ?? "project",
      definition,
      force: parsed.opts.force,
    });
    printEditResult(result, parsed.flags, style);
    return 0;
  }

  if (parsed.action === "edit") {
    if (parsed.opts.force) throw new UsageError("--force is only valid for mcp add");
    if (parsed.opts.url !== undefined && parsed.opts.trailing.length > 0) {
      throw new UsageError("use either --url <url> or -- <command...>, not both");
    }
    const current = readMcpServerDefinition({ projectDir: parsed.flags.projectDir, name: parsed.name, scope });
    if (!current) {
      throw new EditError(`MCP server "${parsed.name}" was not found${scope ? ` in ${scope} configuration` : ""}.`);
    }
    const definition: Record<string, unknown> = structuredClone(current.definition);
    let touched = false;

    if (parsed.opts.url !== undefined) {
      definition.type = "remote";
      definition.url = parsed.opts.url;
      delete definition.command;
      delete definition.cwd;
      touched = true;
    }
    if (parsed.opts.trailing.length > 0) {
      definition.type = "local";
      definition.command = parsed.opts.trailing;
      delete definition.url;
      touched = true;
    }
    if (parsed.opts.env.length > 0) {
      const environment = isPlainObject(definition.environment) ? { ...definition.environment } : {};
      for (const [key, value] of parsed.opts.env) environment[key] = value;
      definition.environment = environment;
      touched = true;
    }
    if (parsed.opts.headers.length > 0) {
      const headerMap = isPlainObject(definition.headers) ? { ...definition.headers } : {};
      for (const [key, value] of parsed.opts.headers) headerMap[key] = value;
      definition.headers = headerMap;
      touched = true;
    }
    if (parsed.opts.disable) {
      definition.disabled = true;
      touched = true;
    }
    if (parsed.opts.enable) {
      delete definition.disabled;
      touched = true;
    }
    if (!touched) {
      throw new UsageError(
        "mcp edit requires at least one of --url, -- <command...>, --env, --header, --enable or --disable",
      );
    }
    const result = editMcpServer({ ...base, name: parsed.name, definition, scope });
    printEditResult(result, parsed.flags, style);
    return 0;
  }

  if (parsed.opts.url !== undefined || parsed.opts.env.length > 0 || parsed.opts.headers.length > 0 || parsed.opts.trailing.length > 0) {
    throw new UsageError(`mcp ${parsed.action} only accepts the server name, --global, --dry-run and common flags`);
  }
  if (parsed.opts.force) throw new UsageError("--force is only valid for mcp add");

  if (parsed.action === "remove") {
    if (parsed.opts.enable || parsed.opts.disable) {
      throw new UsageError("mcp remove does not accept --enable or --disable");
    }
    const result = removeMcpServer({ ...base, name: parsed.name, scope });
    printEditResult(result, parsed.flags, style);
    return 0;
  }

  if (parsed.opts.enable || parsed.opts.disable) {
    throw new UsageError(`mcp ${parsed.action} does not accept --enable or --disable`);
  }
  const result = setMcpDisabled({ ...base, name: parsed.name, disabled: parsed.action === "disable", scope });
  printEditResult(result, parsed.flags, style);
  return 0;
}

function runSkillCommand(
  parsed: Extract<Parsed, { command: "skill" }>,
  style: Style,
): number {
  const base = { projectDir: parsed.flags.projectDir, dryRun: parsed.flags.dryRun };

  if (parsed.action === "add") {
    if (parsed.opts.description === undefined) throw new UsageError("skill add requires --description <text>");
    if (parsed.opts.enable) throw new UsageError("--enable is only valid for skill edit");
    const result = addSkill({
      ...base,
      id: parsed.id,
      scope: parsed.flags.globalOnly ? "global" : "project",
      name: parsed.opts.name,
      description: parsed.opts.description,
      body: parsed.opts.body,
      autoinvoke: parsed.opts.disable ? false : undefined,
    });
    printEditResult(result, parsed.flags, style);
    return 0;
  }

  if (parsed.flags.globalOnly) {
    throw new UsageError(`--global is only valid for skill add (skill ${parsed.action} acts on the active skill).`);
  }

  if (parsed.action === "edit") {
    if (parsed.opts.body !== undefined) throw new UsageError("--body is only valid for skill add");
    if (parsed.opts.name === undefined && parsed.opts.description === undefined && !parsed.opts.disable && !parsed.opts.enable) {
      throw new UsageError("skill edit requires --name, --description, --enable or --disable");
    }
    const result = editSkill({
      ...base,
      id: parsed.id,
      name: parsed.opts.name,
      description: parsed.opts.description,
      autoinvoke: parsed.opts.disable ? false : parsed.opts.enable ? true : undefined,
    });
    printEditResult(result, parsed.flags, style);
    return 0;
  }

  if (parsed.opts.name !== undefined || parsed.opts.description !== undefined || parsed.opts.body !== undefined || parsed.opts.disable || parsed.opts.enable) {
    throw new UsageError("skill remove only accepts the skill ID, --dry-run and common flags");
  }
  const result = removeSkill({ ...base, id: parsed.id });
  printEditResult(result, parsed.flags, style);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  let parsed: Parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`loadout: ${error.message}\nRun \`loadout --help\` for usage.\n`);
      return 2;
    }
    throw error;
  }

  if (parsed.command === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (parsed.command === "version") {
    process.stdout.write(`${packageVersion()}\n`);
    return 0;
  }

  const style = makeStyle(colorEnabled(parsed.flags));

  if (parsed.command === "mcp" || parsed.command === "skill") {
    try {
      return parsed.command === "mcp" ? runMcpCommand(parsed, style) : runSkillCommand(parsed, style);
    } catch (error) {
      if (error instanceof UsageError) {
        process.stderr.write(`loadout: ${error.message}\nRun \`loadout --help\` for usage.\n`);
        return 2;
      }
      if (error instanceof EditError) {
        process.stderr.write(`loadout: ${error.message}\n`);
        return 1;
      }
      throw error;
    }
  }

  if (parsed.command === "tools") {
    const paths = resolvePaths({ projectDir: parsed.flags.projectDir });
    const tools = await fetchMcpTools({ paths, offline: parsed.flags.offline });
    if (!tools.available) {
      process.stderr.write(`loadout: ${tools.reason ?? "MCP tools are unavailable"}\n`);
      return 1;
    }

    let servers = tools.servers;
    if (parsed.server) {
      const normalized = normalizeNamespace(parsed.server);
      const key = Object.keys(servers).find((name) => name === parsed.server || name === normalized);
      if (!key) {
        process.stderr.write(`loadout: no tools reported for MCP server "${parsed.server}"\n`);
        return 1;
      }
      servers = { [key]: servers[key]! };
    }

    if (parsed.flags.json) {
      process.stdout.write(`${JSON.stringify({ project: paths.projectDir, servers }, null, 2)}\n`);
      return 0;
    }

    const report = buildReport({ projectDir: parsed.flags.projectDir });
    const layers = discoverLayers(paths);
    const policies = collectPolicies(paths);

    const lines: string[] = [style.bold("MCP tools") + style.dim(" · " + paths.projectDir)];
    const names = Object.keys(servers).sort();
    if (names.length === 0) {
      lines.push(style.dim("  no MCP tools reported (servers may still be connecting)"));
    }
    for (const name of names) {
      const list = servers[name]!.tools;
      const serverName =
        report.mcp.find((server) => server.name === name || normalizeNamespace(server.name) === name)?.name ?? name;
      lines.push("", style.bold(`${name} (${list.length})`));
      if (list.length === 0) lines.push(style.dim("  none"));
      for (const tool of list) {
        const description = tool.description.replace(/\s+/g, " ").trim();
        const short = description.length > 120 ? description.slice(0, 119).trimEnd() + "…" : description;
        const access = evaluateToolAccess(serverName, tool.name, layers, policies);
        let accessDetail = "";
        if (access.status === "policy deny") {
          const policy =
            access.policy?.effect === "deny" ? access.policy : access.serverPolicy?.effect === "deny" ? access.serverPolicy : undefined;
          if (policy) accessDetail = ` (policy ${policy.rule.action} "${policy.rule.resource}")`;
        } else if (access.permission.rule) {
          accessDetail = ` (rule "${access.permission.rule.resource}")`;
        }
        const status = access.status === "allow" ? "" : ` · ${access.status}${accessDetail}`;
        lines.push(`  • ${tool.name}${status}${short ? " — " + short : ""}`);
      }
    }
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }

  if (parsed.command === "backups") {
    const paths = resolvePaths({ projectDir: parsed.flags.projectDir });
    if (parsed.action === "list") {
      const backups = listBackups({ projectDir: parsed.flags.projectDir });
      if (parsed.flags.json) {
        process.stdout.write(`${JSON.stringify({ project: paths.projectDir, backups }, null, 2)}\n`);
      } else {
        const lines: string[] = [style.bold(`Backups (${backups.length})`) + style.dim(" · " + paths.projectDir)];
        if (backups.length === 0) lines.push(style.dim("  none found"));
        for (const entry of backups) {
          lines.push("");
          lines.push(`  ${style.bold(entry.id)}  ${style.dim(entry.kind)}  ${style.dim(entry.scope)}`);
          lines.push(`    target ${entry.target}`);
          lines.push(`    backup ${entry.backupPath}`);
          lines.push(`    ${style.dim(entry.label)} · ${entry.summary}`);
        }
        process.stdout.write(lines.join("\n") + "\n");
      }
      return 0;
    }

    try {
      const result = restoreBackup({
        projectDir: parsed.flags.projectDir,
        ...(parsed.action === "restore" && parsed.id ? { id: parsed.id } : {}),
        dryRun: parsed.flags.dryRun,
      });
      const editResult: EditResult = {
        summary: result.summary,
        changes: [
          {
            file: result.file,
            scope: result.scope,
            created: false,
            changed: result.diff.length > 0,
            ...(result.backupPath ? { backupPath: result.backupPath } : {}),
            diff: result.diff,
          },
        ],
        warnings: [],
      };
      printEditResult(editResult, parsed.flags, style);
      return 0;
    } catch (error) {
      if (error instanceof BackupError) {
        process.stderr.write(`loadout: ${error.message}\n`);
        return 1;
      }
      throw error;
    }
  }

  const report = await loadReport({
    projectDir: parsed.flags.projectDir,
    globalOnly: parsed.flags.globalOnly,
    offline: parsed.flags.offline,
  });

  const homeDir = resolvePaths({ projectDir: parsed.flags.projectDir }).homeDir;
  const columns = Math.max(60, Math.min(process.stdout.columns ?? 100, 140));
  const renderOptions = {
    style,
    homeDir,
    columns,
    topic: parsed.command === "list" ? parsed.topic : "all",
    showInfo: parsed.flags.showInfo,
  };

  if (parsed.command === "list") {
    if (parsed.flags.json) {
      process.stdout.write(`${JSON.stringify(listJson(report, parsed.topic), null, 2)}\n`);
    } else {
      process.stdout.write(renderList(report, renderOptions));
    }
    return 0;
  }

  if (parsed.flags.json) {
    process.stdout.write(`${JSON.stringify(doctorJson(report), null, 2)}\n`);
  } else {
    process.stdout.write(renderDoctor(report, renderOptions));
  }

  if (report.summary.errors > 0) return 1;
  if (parsed.flags.strict && report.summary.warnings > 0) return 1;
  return 0;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
