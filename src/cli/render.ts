import path from "node:path";

import { displayPath } from "../core/paths.ts";
import type {
  Agent,
  Command,
  Diagnostic,
  DiagnosticLevel,
  LayerKind,
  McpServer,
  Plugin,
  ProjectOverview,
  Report,
  RuntimeInfo,
  Skill,
} from "../core/types.ts";

export interface Style {
  bold(text: string): string;
  dim(text: string): string;
  red(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  cyan(text: string): string;
}

export function makeStyle(enabled: boolean): Style {
  const wrap = (code: string) => (text: string) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : text);
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    red: wrap("31"),
    green: wrap("32"),
    yellow: wrap("33"),
    cyan: wrap("36"),
  };
}

export interface RenderOptions {
  style: Style;
  homeDir: string;
  columns: number;
  topic?: "all" | "mcp" | "skills" | "agents" | "plugins" | "commands" | "projects";
  /** doctor: include info-level diagnostics in human output. */
  showInfo?: boolean;
}

const KIND_LABEL: Record<LayerKind, string> = {
  system: "system",
  global: "global",
  "project-direct": "project",
  "project-dotopencode": "project/.opencode",
};

function shortPath(target: string, projectDir: string, homeDir: string): string {
  const resolved = path.resolve(target);
  const project = path.resolve(projectDir);
  const home = path.resolve(homeDir);
  if (project !== home && resolved.startsWith(project + path.sep)) {
    return `.${path.sep}${resolved.slice(project.length + 1)}`;
  }
  return displayPath(resolved, home);
}

function plural(count: number, word: string): string {
  // "info" is already plural-ish; avoid "infos".
  const suffix = word === "info" ? "" : count === 1 ? "" : "s";
  return `${count} ${word}${suffix}`;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(1, max - 1)).trimEnd() + "…";
}

function quoteArg(arg: string): string {
  return /[\s"'`$\\]/.test(arg) ? JSON.stringify(arg) : arg;
}

function runtimeLabel(runtime: RuntimeInfo, style: Style, homeDir: string): string {
  if (runtime.available) {
    const location = runtime.location ? ` · location ${displayPath(runtime.location, homeDir)}` : "";
    return `${style.green("live")} ${style.dim("at")} ${runtime.url ?? "?"}${style.dim(location)}`;
  }
  if (runtime.reason === "offline") return style.dim("skipped (--offline)");
  return `${style.yellow("unavailable")} ${style.dim("— " + (runtime.reason ?? "no reason"))}`;
}

function renderHeader(report: Report, options: RenderOptions, title: string): string[] {
  const { style, homeDir } = options;
  const lines: string[] = [style.bold(title) + style.dim(" · " + report.projectDir)];

  if (report.layers.length === 0) {
    lines.push("  " + style.dim("config:") + " " + style.dim("none found"));
  } else {
    lines.push("  " + style.dim("config:"));
    for (const layer of report.layers) {
      const invalid = layer.error ? " " + style.red("(invalid)") : "";
      lines.push(
        `    ${style.dim(KIND_LABEL[layer.kind].padEnd(16))} ${shortPath(layer.path, report.projectDir, homeDir)}${invalid}`,
      );
    }
  }
  lines.push("  " + style.dim("runtime:") + " " + runtimeLabel(report.runtime, style, homeDir));
  return lines;
}

interface McpStatusView {
  text: string;
  tone: "green" | "yellow" | "red" | "cyan" | "dim";
  symbol: string;
}

function describeMcpStatus(server: McpServer, runtimeAvailable: boolean): McpStatusView {
  if (server.disabled) return { text: "disabled", tone: "dim", symbol: "○" };
  const live = server.runtimeStatus;
  if (!live) {
    if (runtimeAvailable) return { text: "not loaded", tone: "yellow", symbol: "?" };
    return { text: "unknown", tone: "dim", symbol: "·" };
  }
  switch (live.status) {
    case "connected":
      return { text: "connected", tone: "green", symbol: "✓" };
    case "failed":
      return { text: "failed", tone: "red", symbol: "✗" };
    case "needs_auth":
      return { text: "needs auth", tone: "yellow", symbol: "!" };
    case "pending":
      return { text: "connecting", tone: "cyan", symbol: "…" };
    case "disabled":
      return { text: "disconnected", tone: "dim", symbol: "○" };
    default:
      return { text: live.status, tone: "dim", symbol: "·" };
  }
}

function formatEntries(entries: McpServer["environment"]): string {
  return entries
    .map((entry) => `${entry.key}=${entry.display}${entry.unsetRefs.length > 0 ? " (unset)" : ""}`)
    .join(", ");
}

function renderMcp(report: Report, options: RenderOptions): string[] {
  const { style, homeDir } = options;
  const lines: string[] = ["", style.bold(`MCP servers (${report.mcp.length})`)];
  if (report.mcp.length === 0) {
    lines.push(style.dim("  none configured"));
    return lines;
  }

  const nameWidth = Math.max(4, ...report.mcp.map((server) => server.name.length));
  const detailIndent = "      ";

  for (const server of report.mcp) {
    const status = describeMcpStatus(server, report.runtime.available);
    const statusText = style[status.tone](`${status.symbol} ${status.text}`);
    lines.push(
      `  ${server.name.padEnd(nameWidth)}  ${style.dim(server.type.padEnd(6))} ${style.dim(server.source.scope.padEnd(7))} ${statusText}`,
    );

    if (server.type === "local" && server.command && server.command.length > 0) {
      lines.push(detailIndent + style.dim("$ ") + server.command.map(quoteArg).join(" "));
    } else if (server.type === "remote" && server.url) {
      lines.push(detailIndent + style.dim("url ") + server.url);
    }

    const flags: string[] = [];
    if (server.cwd) flags.push(`cwd ${server.cwd}`);
    if (server.codemode !== undefined) flags.push(`codemode ${server.codemode}`);
    if (server.timeout !== undefined) {
      flags.push(`timeout ${typeof server.timeout === "number" ? server.timeout : JSON.stringify(server.timeout)}`);
    }
    if (server.protocol) flags.push(`protocol ${server.protocol}`);
    if (server.pool !== undefined) flags.push(`pool ${server.pool}`);
    if (server.legacyFormat) flags.push("legacy V1 shape");
    if (flags.length > 0) lines.push(detailIndent + style.dim(flags.join(" · ")));

    if (server.environment.length > 0) {
      lines.push(detailIndent + style.dim("env ") + formatEntries(server.environment));
    }
    if (server.headers.length > 0) {
      lines.push(detailIndent + style.dim("headers ") + formatEntries(server.headers));
    }
    if (!server.oauth.enabled) {
      lines.push(detailIndent + style.dim("oauth off"));
    } else if (server.oauth.entries.length > 0) {
      lines.push(detailIndent + style.dim("oauth ") + formatEntries(server.oauth.entries));
    }
    if (server.overridden.length > 0) {
      lines.push(
        detailIndent +
          style.dim("overrides ") +
          style.dim(server.overridden.map((item) => shortPath(item.path, report.projectDir, homeDir)).join(", ")),
      );
    }
  }

  return lines;
}

function describeSkillBadge(skill: Skill): { symbol: string; tone: "green" | "yellow" | "red" | "dim" } {
  if (skill.permission.effect === "deny") return { symbol: "⊘", tone: "red" };
  if (!skill.autoinvoke) return { symbol: "○", tone: "dim" };
  if (skill.permission.effect === "ask") return { symbol: "!", tone: "yellow" };
  return { symbol: "✓", tone: "green" };
}

function renderSkills(report: Report, options: RenderOptions): string[] {
  const { style, homeDir, columns } = options;
  const lines: string[] = ["", style.bold(`Skills (${report.skills.length})`)];
  if (report.skills.length === 0) {
    lines.push(style.dim("  none found"));
    return lines;
  }

  const idWidth = Math.max(4, ...report.skills.map((skill) => skill.id.length));
  const descWidth = Math.max(40, columns - 6);

  for (const skill of report.skills) {
    const badge = describeSkillBadge(skill);
    const notes: string[] = [];
    if (skill.shadowed.length > 0) notes.push(`shadows ${skill.shadowed.length}`);
    if (skill.permission.effect === "deny") notes.push("denied by permission rule");
    else {
      if (!skill.autoinvoke) notes.push("hidden from model");
      if (skill.permission.effect === "ask") notes.push("asks before loading");
    }
    if (skill.frontmatterError) notes.push("invalid frontmatter");

    let first =
      `  ${style[badge.tone](badge.symbol)} ${skill.id.padEnd(idWidth)}  ` +
      `${style.dim(skill.scope.padEnd(7))} ${shortPath(skill.path, report.projectDir, homeDir)}`;
    if (notes.length > 0) first += "  " + style.dim(notes.join(" · "));
    lines.push(first);

    lines.push(
      "      " + (skill.description ? truncate(skill.description, descWidth) : style.dim("(no description)")),
    );
  }

  return lines;
}

function describeAgentBadge(agent: Agent): { symbol: string; tone: "cyan" | "red" | "dim" } {
  if (agent.disabled) return { symbol: "⊘", tone: "red" };
  if (agent.hidden) return { symbol: "○", tone: "dim" };
  return { symbol: "◆", tone: "cyan" };
}

function renderAgents(report: Report, options: RenderOptions): string[] {
  const { style, homeDir, columns } = options;
  const lines: string[] = ["", style.bold(`Agents (${report.agents.length})`)];
  if (report.agents.length === 0) {
    lines.push(style.dim("  none found"));
    return lines;
  }

  const idWidth = Math.max(4, ...report.agents.map((agent) => agent.id.length));
  const modeWidth = Math.max(6, ...report.agents.map((agent) => agent.mode.length));
  const descWidth = Math.max(40, columns - 6);

  for (const agent of report.agents) {
    const badge = describeAgentBadge(agent);
    const notes: string[] = [];
    if (agent.name && agent.name !== agent.pathId) notes.push(`file ${agent.pathId}`);
    if (agent.hidden) notes.push("hidden");
    if (agent.disabled) notes.push("disabled");
    if (agent.shadowed.length > 0) notes.push(`shadows ${agent.shadowed.length}`);

    let first =
      `  ${style[badge.tone](badge.symbol)} ${agent.id.padEnd(idWidth)}  ` +
      `${style.dim(agent.mode.padEnd(modeWidth))} ${shortPath(agent.path, report.projectDir, homeDir)}`;
    if (notes.length > 0) first += "  " + style.dim(notes.join(" · "));
    lines.push(first);
    lines.push(
      "      " + (agent.description ? truncate(agent.description, descWidth) : style.dim("(no description)")),
    );
  }

  return lines;
}

function pluginTone(plugin: Plugin): "green" | "red" | "yellow" | "cyan" | "dim" {
  if (plugin.state === "failed") return "red";
  if (plugin.state === "active") return "green";
  if (plugin.state === "removed") return "dim";
  if (plugin.state === "not loaded" || plugin.state === "discovered") return "yellow";
  return "cyan";
}

function pluginSymbol(plugin: Plugin): string {
  if (plugin.state === "failed") return "✗";
  if (plugin.state === "active") return "✓";
  if (plugin.state === "removed") return "○";
  if (plugin.state === "not loaded" || plugin.state === "discovered") return "!";
  return "·";
}

function renderPlugins(report: Report, options: RenderOptions): string[] {
  const { style, homeDir, columns } = options;
  const lines: string[] = ["", style.bold(`Plugins (${report.plugins.length})`)];
  if (report.plugins.length === 0) {
    lines.push(style.dim("  none found"));
    return lines;
  }
  const idWidth = Math.max(8, ...report.plugins.map((plugin) => plugin.id.length));
  const detailWidth = Math.max(30, columns - idWidth - 12);
  for (const plugin of report.plugins) {
    const tone = pluginTone(plugin);
    const notes: string[] = [plugin.sourceLabel];
    if (plugin.features.length > 0) notes.push(plugin.features.join("+"));
    if (plugin.configPath) notes.push(`config ${shortPath(plugin.configPath, report.projectDir, homeDir)}`);
    lines.push(
      `  ${style[tone](pluginSymbol(plugin))} ${plugin.id.padEnd(idWidth)}  ${style[tone](plugin.state.padEnd(11))} ${style.dim(truncate(notes.join(" · "), detailWidth))}`,
    );
    if (plugin.error) lines.push("      " + style.red(truncate(plugin.error, Math.max(30, columns - 8))));
  }
  return lines;
}

function renderCommands(report: Report, options: RenderOptions): string[] {
  const { style, columns } = options;
  const lines: string[] = ["", style.bold(`Commands (${report.commands.length})`)];
  if (report.commands.length === 0) {
    lines.push(style.dim("  none found"));
    return lines;
  }
  const nameWidth = Math.max(8, ...report.commands.map((command) => command.name.length));
  const descWidth = Math.max(24, columns - nameWidth - 22);
  for (const command of report.commands) {
    const loaded = command.origin === "runtime" || command.runtimeLoaded;
    const symbol = loaded ? "✓" : report.runtime.available ? "!" : "·";
    const tone = loaded ? "green" : report.runtime.available ? "yellow" : "dim";
    const meta = `${command.origin}${command.scope ? " · " + command.scope : ""}`;
    lines.push(
      `  ${style[tone](symbol)} ${command.name.padEnd(nameWidth)}  ${style.dim(meta.padEnd(18))} ${
        command.description ? truncate(command.description, descWidth) : style.dim("(no description)")
      }`,
    );
  }
  return lines;
}

function renderProjectOverrides(project: ProjectOverview, report: Report, options: RenderOptions): string[] {
  const { style, homeDir, columns } = options;
  const lines: string[] = [];
  const width = Math.max(30, columns - 8);
  if (project.overrides.length > 0) {
    lines.push("      " + style.dim(`overrides global (${project.overrides.length}):`));
    for (const override of project.overrides) {
      lines.push(
        `        ${style.cyan(override.kind)} ${override.name} ← ${shortPath(override.winner.path, report.projectDir, homeDir)}`,
      );
      for (const ref of override.overridden) {
        lines.push(style.dim(`          overrides ${shortPath(ref.path, report.projectDir, homeDir)} (${ref.scope})`));
      }
    }
  }
  if (project.additions.length > 0) {
    lines.push("      " + style.dim(`project additions (${project.additions.length}):`));
    for (const addition of project.additions) {
      lines.push(
        `        ${style.cyan(addition.kind)} ${addition.name} · ${shortPath(addition.path, report.projectDir, homeDir)}`,
      );
    }
  }
  if (project.duplicates.length > 0) {
    lines.push("      " + style.yellow(`duplicates (${project.duplicates.length}):`));
    for (const duplicate of project.duplicates) {
      lines.push(`        ${style.yellow(`${duplicate.kind} ${duplicate.name}`)}`);
      for (const location of duplicate.locations) {
        const where = location.project ? shortPath(location.project, report.projectDir, homeDir) : "global";
        lines.push(
          "          " + style.dim(truncate(`${where} · ${shortPath(location.path, report.projectDir, homeDir)} (${location.scope})`, width)),
        );
      }
    }
  }
  return lines;
}

function renderProjects(report: Report, options: RenderOptions): string[] {
  const { style, homeDir } = options;
  const view = report.crossProject;
  const lines: string[] = ["", style.bold(`Projects (${view.projects.length})`)];
  lines.push(
    "  " +
      style.dim(
        `global baseline: ${view.global.mcp.length} MCP · ${view.global.skills.length} skills · ${view.global.agents.length} agents`,
      ),
  );
  if (view.projects.length === 0) {
    lines.push(style.dim("  no projects found"));
    return lines;
  }
  for (const project of view.projects) {
    const symbol = project.isCurrent ? "●" : project.overrides.length > 0 ? "◆" : "◇";
    const tone = project.isCurrent ? "cyan" : project.overrides.length > 0 ? "yellow" : "dim";
    const name = project.name ?? project.directory;
    lines.push(
      `  ${style[tone](symbol)} ${style.bold(name)}  ${style.dim(shortPath(project.directory, report.projectDir, homeDir))}${
        project.isCurrent ? style.dim(" · current") : ""
      }`,
    );
    lines.push(
      "      " +
        style.dim(
          `${project.overrides.length} overrides · ${project.additions.length} additions · ${project.duplicates.length} duplicates · ${project.layers.length} project config file${project.layers.length === 1 ? "" : "s"}`,
        ),
    );
    lines.push(...renderProjectOverrides(project, report, options));
  }
  if (view.duplicates.length > 0) {
    lines.push("", style.bold(`Cross-project duplicates (${view.duplicates.length})`));
    for (const duplicate of view.duplicates) {
      lines.push(`  ${style.yellow(`${duplicate.kind} ${duplicate.name}`)}`);
      for (const location of duplicate.locations) {
        const where = location.project ? shortPath(location.project, report.projectDir, homeDir) : "global";
        lines.push(
          "    " + style.dim(`${where} · ${shortPath(location.path, report.projectDir, homeDir)} (${location.scope})`),
        );
      }
    }
  }
  return lines;
}

export function renderList(report: Report, options: RenderOptions): string {
  const { style } = options;
  const topic = options.topic ?? "all";
  const lines = renderHeader(report, options, "OpenCode loadout");

  if (topic === "all" || topic === "mcp") lines.push(...renderMcp(report, options));
  if (topic === "all" || topic === "skills") lines.push(...renderSkills(report, options));
  if (topic === "all" || topic === "agents") lines.push(...renderAgents(report, options));
  if (topic === "all" || topic === "plugins") lines.push(...renderPlugins(report, options));
  if (topic === "all" || topic === "commands") lines.push(...renderCommands(report, options));
  if (topic === "all" || topic === "projects") lines.push(...renderProjects(report, options));

  const { errors, warnings, info } = report.summary;
  if (errors + warnings + info > 0) {
    lines.push(
      "",
      style.dim(`diagnostics: ${plural(errors, "error")} · ${plural(warnings, "warning")} · ${plural(info, "info")} — run \`loadout doctor\``),
    );
  }

  return lines.join("\n") + "\n";
}

interface LevelMeta {
  symbol: string;
  label: string;
  tone: "red" | "yellow" | "cyan";
}

function levelMeta(level: DiagnosticLevel): LevelMeta {
  if (level === "error") return { symbol: "✗", label: "error", tone: "red" };
  if (level === "warn") return { symbol: "!", label: "warn", tone: "yellow" };
  return { symbol: "i", label: "info", tone: "cyan" };
}

export function wrapText(text: string, width: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    // Never split a long token (paths, URLs, IDs); let the terminal wrap it.
    if (word.length > width) {
      if (current) {
        lines.push(current);
        current = "";
      }
      lines.push(word);
      continue;
    }
    if (current === "") current = word;
    else if (current.length + 1 + word.length <= width) current += " " + word;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function renderDiagnostic(diagnostic: Diagnostic, report: Report, options: RenderOptions, codeWidth: number): string[] {
  const { style, homeDir, columns } = options;
  const meta = levelMeta(diagnostic.level);

  let message = diagnostic.message;
  if (diagnostic.path && !message.includes(diagnostic.path)) {
    message += ` · ${shortPath(diagnostic.path, report.projectDir, homeDir)}`;
  }

  const prefixWidth = 2 + 1 + 1 + 5 + 1 + codeWidth + 2;
  const textWidth = Math.max(40, columns - prefixWidth);
  const wrapped = wrapText(message, textWidth);

  const prefix =
    `  ${style[meta.tone](meta.symbol)} ${style[meta.tone](meta.label.padEnd(5))} ` +
    `${style.dim(diagnostic.code.padEnd(codeWidth))}  `;

  return wrapped.map((line, index) => (index === 0 ? prefix + line : " ".repeat(prefixWidth) + line));
}

export function renderDoctor(report: Report, options: RenderOptions): string {
  const { style } = options;
  const lines = renderHeader(report, options, "OpenCode loadout doctor");
  lines.push("");

  const shown = options.showInfo ? report.diagnostics : report.diagnostics.filter((item) => item.level !== "info");

  if (shown.length === 0) {
    lines.push(`  ${style.green("✓")} No issues found.`);
  } else {
    const codeWidth = Math.max(...shown.map((diagnostic) => diagnostic.code.length));
    for (const diagnostic of shown) {
      lines.push(...renderDiagnostic(diagnostic, report, options, codeWidth));
    }
  }

  const hiddenInfo = report.diagnostics.length - shown.length;
  if (hiddenInfo > 0) {
    lines.push(
      "",
      style.dim(`  ${plural(hiddenInfo, "info")} diagnostics hidden — pass --all to show them`),
    );
  }

  const { errors, warnings, info } = report.summary;
  lines.push(
    "",
    style.bold(`${plural(errors, "error")} · ${plural(warnings, "warning")} · ${plural(info, "info")}`),
  );

  return lines.join("\n") + "\n";
}
