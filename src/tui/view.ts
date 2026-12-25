import type { ToolAccess } from "../core/tools.ts";
import type {
  Agent,
  Command,
  Diagnostic,
  DiagnosticLevel,
  DuplicateEntry,
  McpServer,
  Plugin,
  ProjectOverview,
  Report,
  SensitiveEntry,
  Skill,
} from "../core/types.ts";

/**
 * Pure presentation layer for the Loadout TUI page: row models, detail text
 * lines, layout math and filtering. No JSX, Solid or OpenTUI imports here so
 * it can be unit-tested with `bun test` and reused by a different renderer.
 */

export type Tab = "mcp" | "skills" | "agents" | "plugins" | "commands" | "projects" | "doctor";

export type Tone = "base" | "muted" | "faint" | "success" | "warning" | "error" | "info";

export interface DisplayLine {
  text: string;
  tone: Tone;
  bold?: boolean;
}

export interface Badge {
  symbol: string;
  label: string;
  tone: Tone;
}

export interface ListRow {
  key: string;
  title: string;
  meta: string;
  badge: Badge;
  /** Optional tone for the meta text (defaults to muted; selected rows use the action color). */
  metaTone?: Tone;
}

export interface McpRow extends ListRow {
  server: McpServer;
}

export interface SkillRow extends ListRow {
  skill: Skill;
}

export interface DiagnosticRow extends ListRow {
  diagnostic: Diagnostic;
}

export interface AgentRow extends ListRow {
  agent: Agent;
}

export interface PluginRow extends ListRow {
  plugin: Plugin;
}

export interface CommandRow extends ListRow {
  command: Command;
}

export interface ProjectRow extends ListRow {
  project: ProjectOverview;
}

export type PathFormatter = (target: string) => string;

export function normalizeTab(value: unknown): Tab {
  return value === "skills" ||
    value === "agents" ||
    value === "plugins" ||
    value === "commands" ||
    value === "projects" ||
    value === "doctor" ||
    value === "mcp"
    ? value
    : "mcp";
}

/** Same normalization OpenCode uses for MCP tool namespaces. */
export function mcpNamespace(serverName: string): string {
  return serverName.replace(/[^a-zA-Z0-9_-]/g, "_");
}

// ---------------------------------------------------------------------------
// Badges
// ---------------------------------------------------------------------------

export function mcpBadge(server: McpServer, runtimeAvailable: boolean): Badge {
  if (server.policy?.effect === "deny") return { symbol: "⊘", label: "blocked by policy", tone: "error" };
  if (server.disabled) return { symbol: "○", label: "disabled", tone: "muted" };
  const live = server.runtimeStatus;
  if (!live) {
    if (runtimeAvailable) return { symbol: "?", label: "not loaded", tone: "warning" };
    return { symbol: "·", label: "unknown", tone: "muted" };
  }
  switch (live.status) {
    case "connected":
      return { symbol: "✓", label: "connected", tone: "success" };
    case "failed":
      return { symbol: "✗", label: "failed", tone: "error" };
    case "needs_auth":
      return { symbol: "!", label: "needs auth", tone: "warning" };
    case "pending":
      return { symbol: "…", label: "connecting", tone: "info" };
    case "disabled":
      return { symbol: "○", label: "disconnected", tone: "muted" };
    default:
      return { symbol: "·", label: live.status, tone: "muted" };
  }
}

export function skillBadge(skill: Skill): Badge {
  if (skill.policy?.effect === "deny") return { symbol: "⊘", label: "blocked by policy", tone: "error" };
  if (skill.permission.effect === "deny") return { symbol: "⊘", label: "denied by permission rule", tone: "error" };
  if (!skill.autoinvoke) return { symbol: "○", label: "hidden from model (autoinvoke: false)", tone: "muted" };
  if (skill.permission.effect === "ask") return { symbol: "!", label: "asks before loading", tone: "warning" };
  return { symbol: "✓", label: "advertised to model", tone: "success" };
}

export function diagnosticBadge(level: DiagnosticLevel): Badge {
  if (level === "error") return { symbol: "✗", label: "error", tone: "error" };
  if (level === "warn") return { symbol: "!", label: "warning", tone: "warning" };
  return { symbol: "i", label: "info", tone: "info" };
}

export function agentBadge(agent: Agent): Badge {
  if (agent.disabled) return { symbol: "⊘", label: "disabled", tone: "error" };
  if (agent.hidden) return { symbol: "○", label: "hidden", tone: "muted" };
  return { symbol: "◆", label: agent.mode, tone: "info" };
}

export function pluginBadge(plugin: Plugin): Badge {
  switch (plugin.state) {
    case "failed":
      return { symbol: "✗", label: "failed", tone: "error" };
    case "active":
      return { symbol: "✓", label: "active", tone: "success" };
    case "removed":
      return { symbol: "○", label: "removed", tone: "muted" };
    case "not loaded":
      return { symbol: "!", label: "not loaded", tone: "warning" };
    case "discovered":
      return { symbol: "!", label: "discovered", tone: "warning" };
    case "configured":
      return { symbol: "·", label: "configured", tone: "info" };
  }
}

export function commandBadge(command: Command, runtimeAvailable: boolean): Badge {
  if (command.origin === "runtime") return { symbol: "✓", label: "runtime", tone: "success" };
  if (command.runtimeLoaded) return { symbol: "✓", label: "loaded", tone: "success" };
  if (runtimeAvailable) return { symbol: "!", label: "not loaded", tone: "warning" };
  return { symbol: "·", label: "local", tone: "muted" };
}

export function projectBadge(project: ProjectOverview): Badge {
  if (project.isCurrent) return { symbol: "●", label: "current", tone: "info" };
  if (project.overrides.length > 0) return { symbol: "◆", label: "overrides", tone: "warning" };
  return { symbol: "◇", label: "project", tone: "muted" };
}

// ---------------------------------------------------------------------------
// Filtering and rows
// ---------------------------------------------------------------------------

export function filterMcpServers(servers: readonly McpServer[], query: string): McpServer[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...servers];
  return servers.filter((server) =>
    [
      server.name,
      server.type,
      server.source.scope,
      server.url ?? "",
      server.command?.join(" ") ?? "",
      server.legacyFormat ? "legacy v1" : "",
    ].some((value) => value.toLowerCase().includes(q)),
  );
}

export function filterSkills(skills: readonly Skill[], query: string): Skill[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...skills];
  return skills.filter((skill) =>
    [skill.id, skill.name, skill.description ?? "", skill.scope, skill.origin, skill.path, skill.content ?? ""].some(
      (value) => value.toLowerCase().includes(q),
    ),
  );
}

export function filterAgents(agents: readonly Agent[], query: string): Agent[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...agents];
  return agents.filter((agent) =>
    [
      agent.id,
      agent.pathId,
      agent.name ?? "",
      agent.description ?? "",
      agent.mode,
      agent.model ?? "",
      agent.scope,
      agent.path,
      agent.body,
    ].some((value) => value.toLowerCase().includes(q)),
  );
}

export function filterDiagnostics(diagnostics: readonly Diagnostic[], query: string): Diagnostic[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...diagnostics];
  return diagnostics.filter((diagnostic) =>
    [diagnostic.code, diagnostic.message, diagnostic.entity ?? "", diagnostic.path ?? "", diagnostic.level].some(
      (value) => value.toLowerCase().includes(q),
    ),
  );
}

export function filterPlugins(plugins: readonly Plugin[], query: string): Plugin[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...plugins];
  return plugins.filter((plugin) =>
    [
      plugin.id,
      plugin.sourceType,
      plugin.sourceLabel,
      plugin.sourcePath ?? "",
      plugin.state,
      plugin.error ?? "",
      plugin.features.join(" "),
      plugin.origin,
      plugin.configPath ?? "",
      plugin.scope ?? "",
      (plugin.optionsKeys ?? []).join(" "),
      (plugin.shadowed ?? []).map((item) => item.path).join(" "),
    ].some((value) => value.toLowerCase().includes(q)),
  );
}

export function filterCommands(commands: readonly Command[], query: string): Command[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...commands];
  return commands.filter((command) =>
    [
      command.name,
      command.description ?? "",
      command.template,
      command.agent ?? "",
      command.model ?? "",
      command.origin,
      command.path ?? "",
      command.scope ?? "",
      command.content ?? "",
      command.shadowed.map((item) => item.path).join(" "),
    ].some((value) => value.toLowerCase().includes(q)),
  );
}

function projectSearchValues(project: ProjectOverview): string[] {
  return [
    project.directory,
    project.name ?? "",
    ...project.layers.map((layer) => layer.path),
    ...project.overrides.flatMap((override) => [
      override.kind,
      override.name,
      override.winner.path,
      ...override.overridden.map((item) => item.path),
    ]),
    ...project.additions.flatMap((addition) => [addition.kind, addition.name, addition.path]),
    ...project.duplicates.flatMap((duplicate) => [
      duplicate.kind,
      duplicate.name,
      ...duplicate.locations.map((location) => `${location.project ?? "global"} ${location.path}`),
    ]),
  ];
}

export function filterProjects(projects: readonly ProjectOverview[], query: string): ProjectOverview[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...projects];
  return projects.filter((project) => projectSearchValues(project).some((value) => value.toLowerCase().includes(q)));
}

export function buildMcpRows(
  report: Report,
  query: string,
  toolCounts?: Readonly<Record<string, number>>,
): McpRow[] {
  return filterMcpServers(report.mcp, query).map((server) => {
    const badge = mcpBadge(server, report.runtime.available);
    const count = toolCounts?.[mcpNamespace(server.name)];
    const tools = count === undefined ? "" : ` · ${count} tool${count === 1 ? "" : "s"}`;
    return {
      key: server.name,
      title: server.name,
      meta: `${server.type} · ${badge.label}${tools}`,
      metaTone: badge.tone,
      badge,
      server,
    };
  });
}

export function buildSkillRows(report: Report, query: string): SkillRow[] {
  return filterSkills(report.skills, query).map((skill) => {
    const badge = skillBadge(skill);
    const notes: string[] = [skill.scope];
    if (skill.shadowed.length > 0) notes.push(`shadows ${skill.shadowed.length}`);
    if (skill.policy?.effect === "deny") notes.push("blocked by policy");
    else if (skill.permission.effect === "deny") notes.push("denied");
    else if (!skill.autoinvoke) notes.push("hidden");
    else if (skill.permission.effect === "ask") notes.push("asks");
    return {
      key: skill.id,
      title: skill.id,
      meta: notes.join(" · "),
      badge,
      skill,
    };
  });
}

export function buildAgentRows(report: Report, query: string): AgentRow[] {
  return filterAgents(report.agents, query).map((agent) => {
    const badge = agentBadge(agent);
    const notes = [agent.mode, agent.scope];
    if (agent.name && agent.name !== agent.pathId) notes.push("name override");
    if (agent.shadowed.length > 0) notes.push(`shadows ${agent.shadowed.length}`);
    if (agent.hidden) notes.push("hidden");
    if (agent.disabled) notes.push("disabled");
    return {
      key: agent.id,
      title: agent.id,
      meta: notes.join(" · "),
      badge,
      agent,
    };
  });
}

export function buildPluginRows(report: Report, query: string): PluginRow[] {
  return filterPlugins(report.plugins, query).map((plugin) => {
    const badge = pluginBadge(plugin);
    const notes = [plugin.sourceLabel];
    if (plugin.features.length > 0) notes.push(plugin.features.join("+"));
    if (plugin.updating) notes.push("updating…");
    else if (plugin.outdated) notes.push("update available");
    if (plugin.configPath) notes.push("config");
    return {
      key: `plugin:${plugin.id}:${plugin.sourceType}`,
      title: plugin.id,
      meta: notes.join(" · "),
      metaTone: badge.tone,
      badge,
      plugin,
    };
  });
}

export function buildCommandRows(
  report: Report,
  query: string,
  runtimeAvailable = report.runtime.available,
): CommandRow[] {
  return filterCommands(report.commands, query).map((command) => {
    const badge = commandBadge(command, runtimeAvailable);
    const notes: string[] = [command.origin];
    if (command.scope) notes.push(command.scope);
    if (command.description) notes.push(truncateText(command.description, 42));
    return {
      key: `command:${command.name}`,
      title: command.name,
      meta: notes.join(" · "),
      metaTone: badge.tone,
      badge,
      command,
    };
  });
}

export function buildProjectRows(
  report: Report,
  query: string,
  fmtPath: PathFormatter,
  onlyOverrides = false,
): ProjectRow[] {
  const projects = filterProjects(report.crossProject.projects, query).filter(
    (project) => !onlyOverrides || project.overrides.length > 0,
  );
  return projects.map((project) => {
    const badge = projectBadge(project);
    const notes = [
      fmtPath(project.directory),
      `${project.overrides.length} overrides`,
      `${project.additions.length} additions`,
      `${project.duplicates.length} duplicates`,
    ];
    return {
      key: `project:${project.directory}`,
      title: project.name ?? project.directory,
      meta: notes.join(" · "),
      metaTone: badge.tone,
      badge,
      project,
    };
  });
}

export function buildDiagnosticRows(report: Report, fmtPath: PathFormatter, query = ""): DiagnosticRow[] {
  return filterDiagnostics(report.diagnostics, query).map((diagnostic, index) => {
    const meta = diagnostic.entity ?? (diagnostic.path ? fmtPath(diagnostic.path) : "");
    return {
      key: `${index}:${diagnostic.code}:${diagnostic.entity ?? ""}`,
      title: diagnostic.code,
      meta,
      badge: diagnosticBadge(diagnostic.level),
      diagnostic,
    };
  });
}

export function summaryText(report: Report, compact = false): string {
  const connected = report.mcp.filter((server) => server.runtimeStatus?.status === "connected").length;
  const { errors, warnings, info } = report.summary;
  const mcp = compact
    ? `${report.mcp.length} MCP`
    : report.mcp.length === 0
      ? "0 MCP"
      : `${report.mcp.length} MCP (${connected} connected)`;
  return [
    mcp,
    `${report.skills.length} skills`,
    `${report.agents.length} agents`,
    `${errors} ${errors === 1 ? "error" : "errors"}`,
    `${warnings} ${warnings === 1 ? "warning" : "warnings"}`,
    `${info} info`,
  ].join(" · ");
}

// ---------------------------------------------------------------------------
// Layout and windowing
// ---------------------------------------------------------------------------

export interface Layout {
  wide: boolean;
  /** Rows available for the list/detail panes (header, tabs and footer removed). */
  contentHeight: number;
  listWidth: number;
  listHeight: number;
  listRows: number;
  detailWidth: number;
  detailHeight: number;
  detailRows: number;
  detailInnerWidth: number;
}

/**
 * Page chrome: 2 header rows, 1 tab row, 2 footer rows (hints + host-footer
 * spacer). Wide terminals use a side-by-side master/detail; narrower ones
 * stack the list above the detail pane.
 */
export function computeLayout(width: number, height: number): Layout {
  const contentHeight = Math.max(4, height - 5);
  const wide = width >= 100;

  if (wide) {
    const listWidth = Math.max(38, Math.min(58, Math.floor(width * 0.44)));
    // 1 column is reserved for the divider between panes.
    const detailWidth = Math.max(20, width - listWidth - 1);
    return {
      wide,
      contentHeight,
      listWidth,
      listHeight: contentHeight,
      listRows: Math.max(1, contentHeight - 1),
      detailWidth,
      detailHeight: contentHeight,
      detailRows: Math.max(1, contentHeight - 1),
      detailInnerWidth: Math.max(10, detailWidth - 4),
    };
  }

  const listHeight = Math.max(4, Math.floor(contentHeight * 0.48));
  const detailHeight = Math.max(3, contentHeight - listHeight);
  return {
    wide,
    contentHeight,
    listWidth: width,
    listHeight,
    listRows: Math.max(1, listHeight - 1),
    detailWidth: width,
    detailHeight,
    detailRows: Math.max(1, detailHeight - 1),
    detailInnerWidth: Math.max(10, width - 4),
  };
}

/** First item index of a fixed-height window that keeps `selected` visible. */
export function windowStart(selected: number, total: number, rows: number): number {
  if (total <= rows || rows <= 0) return 0;
  const maxStart = total - rows;
  const start = selected - Math.floor(rows / 2);
  return Math.max(0, Math.min(start, maxStart));
}

export function moveIndex(current: number, delta: number, total: number, wrap = true): number {
  if (total <= 0) return 0;
  if (wrap) {
    const start = Math.max(0, Math.min(current, total - 1));
    return (((start + delta) % total) + total) % total;
  }
  return Math.max(0, Math.min(current + delta, total - 1));
}

export function truncateText(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max === 1) return "…";
  return text.slice(0, max - 1).trimEnd() + "…";
}

/** Word-wrap text, hard-splitting tokens longer than `width` so no line overflows. */
export function wrapDisplayText(text: string, width: number): string[] {
  const max = Math.max(4, width);
  const out: string[] = [];

  for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
    const words = rawLine.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      out.push("");
      continue;
    }

    let current = "";
    const flush = () => {
      if (current !== "") {
        out.push(current);
        current = "";
      }
    };

    for (let word of words) {
      while (word.length > max) {
        flush();
        out.push(word.slice(0, max));
        word = word.slice(max);
      }
      if (word === "") continue;
      if (current === "") current = word;
      else if (current.length + 1 + word.length <= max) current += " " + word;
      else {
        flush();
        current = word;
      }
    }
    flush();
  }

  return out.length > 0 ? out : [""];
}

// ---------------------------------------------------------------------------
// Detail lines
// ---------------------------------------------------------------------------

export interface DetailWindow {
  lines: DisplayLine[];
  /** Clamped scroll offset used. */
  offset: number;
  maxOffset: number;
  hiddenAbove: number;
  hiddenBelow: number;
}

/** Slice full detail lines to a viewport, tracking how much is hidden. */
export function windowDetail(lines: readonly DisplayLine[], offset: number, height: number): DetailWindow {
  const limit = Math.max(1, height);
  const maxOffset = Math.max(0, lines.length - limit);
  const clamped = Math.max(0, Math.min(offset, maxOffset));
  const visible = lines.slice(clamped, clamped + limit);
  return {
    lines: visible,
    offset: clamped,
    maxOffset,
    hiddenAbove: clamped,
    hiddenBelow: Math.max(0, lines.length - clamped - visible.length),
  };
}

interface DetailBuilder {
  readonly lines: DisplayLine[];
  push(text: string, tone?: Tone, bold?: boolean): void;
  blank(): void;
}

function createDetailBuilder(width: number): DetailBuilder {
  const lines: DisplayLine[] = [];

  return {
    lines,
    push(text, tone = "base", bold = false) {
      for (const part of wrapDisplayText(text, width)) {
        lines.push(bold ? { text: part, tone, bold: true } : { text: part, tone });
      }
    },
    blank() {
      if (lines.length > 0 && lines[lines.length - 1]!.text !== "") {
        lines.push({ text: "", tone: "muted" });
      }
    },
  };
}

function quoteArg(arg: string): string {
  return /[\s"'`$\\]/.test(arg) ? JSON.stringify(arg) : arg;
}

function pushEntries(detail: DetailBuilder, heading: string, entries: readonly SensitiveEntry[]): void {
  if (entries.length === 0) return;
  detail.blank();
  detail.push(heading, "muted", true);
  for (const entry of entries) {
    const unset = entry.unsetRefs.length > 0;
    const secret = entry.literal && entry.looksSensitive;
    const suffix = unset ? " (unset)" : secret ? " (literal)" : "";
    detail.push(`  ${entry.key}=${entry.display}${suffix}`, unset || secret ? "warning" : "base");
  }
}

function levelPrefix(level: DiagnosticLevel): string {
  if (level === "error") return "✗";
  if (level === "warn") return "!";
  return "i";
}

function pushDiagnostics(
  detail: DetailBuilder,
  diagnostics: readonly Diagnostic[],
  predicate: (diagnostic: Diagnostic) => boolean,
  heading: string,
): void {
  const matching = diagnostics.filter(predicate);
  if (matching.length === 0) return;
  detail.blank();
  detail.push(`${heading} (${matching.length})`, "muted", true);
  for (const diagnostic of matching) {
    detail.push(`${levelPrefix(diagnostic.level)} ${diagnostic.code}`, diagnosticBadge(diagnostic.level).tone, true);
    detail.push(`  ${diagnostic.message}`, "base");
  }
}

function pushMarkdownContent(detail: DetailBuilder, content: string, width: number, maxLines = 600): void {
  const rawLines = content.replace(/\r\n?/g, "\n").split("\n");
  let count = 0;
  let truncated = false;

  for (const rawLine of rawLines) {
    if (count >= maxLines) {
      truncated = true;
      break;
    }
    const expanded = rawLine.replace(/\t/g, "  ");
    if (expanded.trim() === "") {
      detail.lines.push({ text: "", tone: "muted" });
      count += 1;
      continue;
    }
    const leading = /^\s*/.exec(expanded)![0];
    const indent = leading.length > Math.max(0, width - 12) ? "" : leading;
    const body = expanded.slice(indent.length);
    for (const part of wrapDisplayText(body, Math.max(4, width - indent.length))) {
      if (count >= maxLines) {
        truncated = true;
        break;
      }
      detail.lines.push({ text: indent + part, tone: "base" });
      count += 1;
    }
    if (truncated) break;
  }

  if (truncated) {
    detail.lines.push({ text: `… content truncated at ${maxLines} lines`, tone: "muted" });
  }
}

export interface McpToolInfo {
  name: string;
  description: string;
}

export function filterTools(tools: ReadonlyArray<McpToolInfo>, query: string): McpToolInfo[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...tools];
  return tools.filter((tool) =>
    [tool.name, tool.description].some((value) => value.toLowerCase().includes(q)),
  );
}

export interface McpDetailOptions {
  /** Live filter applied to the tool list. */
  toolQuery?: string;
  /** Set to false to collapse tool descriptions. */
  showToolDescriptions?: boolean;
  /** Per-tool permission/policy evaluation. */
  toolAccess?: (tool: McpToolInfo) => ToolAccess | undefined;
  /** Shown when the tool catalog could not be fetched. */
  toolsError?: string;
}

export function mcpDetailLines(
  server: McpServer,
  report: Report,
  width: number,
  fmtPath: PathFormatter,
  tools?: ReadonlyArray<McpToolInfo>,
  options: McpDetailOptions = {},
): DisplayLine[] {
  const detail = createDetailBuilder(width);
  const badge = mcpBadge(server, report.runtime.available);

  detail.push(server.name, "base", true);
  detail.push(`${badge.symbol} ${badge.label}`, badge.tone);
  if (server.policy) {
    const source = server.policy.source ? ` · ${fmtPath(server.policy.source)}` : "";
    detail.push(
      `policy ${server.policy.effect}: ${server.policy.rule.action} "${server.policy.rule.resource}"${source}`,
      server.policy.effect === "deny" ? "error" : "muted",
    );
  }
  if (server.runtimeStatus?.error) detail.push(server.runtimeStatus.error, "error");
  if (server.runtimeStatus?.status === "needs_auth") {
    detail.push(`Sign in: run /mcps in OpenCode or "opencode mcp auth ${server.name}"`, "warning");
  }

  detail.blank();
  const kind = [server.type, `scope ${server.source.scope}`];
  if (server.legacyFormat) kind.push("legacy V1 shape");
  detail.push(kind.join(" · "), "muted");
  detail.push(`source ${fmtPath(server.source.path)}`, "muted");

  if (server.type === "local" && server.command && server.command.length > 0) {
    detail.blank();
    detail.push("command", "muted", true);
    detail.push("  $ " + server.command.map(quoteArg).join(" "), "base");
  } else if (server.type === "remote" && server.url) {
    detail.blank();
    detail.push("url", "muted", true);
    detail.push("  " + server.url, "base");
  }

  const flags: string[] = [];
  if (server.cwd) flags.push(`cwd ${server.cwd}`);
  if (server.codemode !== undefined) flags.push(`codemode ${server.codemode}`);
  if (server.timeout !== undefined) {
    flags.push(`timeout ${typeof server.timeout === "number" ? server.timeout : JSON.stringify(server.timeout)}`);
  }
  if (server.protocol) flags.push(`protocol ${server.protocol}`);
  if (server.pool !== undefined) flags.push(`pool ${server.pool}`);
  if (flags.length > 0) {
    detail.blank();
    detail.push(flags.join(" · "), "muted");
  }

  if (tools !== undefined) {
    detail.blank();
    const query = options.toolQuery?.trim() ?? "";
    const visible = filterTools(tools, query);
    const heading = query ? `tools (${visible.length}/${tools.length})` : `tools (${tools.length})`;
    detail.push(
      options.showToolDescriptions === false ? `${heading} · descriptions hidden` : heading,
      "muted",
      true,
    );

    const pushIndented = (text: string, tone: Tone, indent = "      ") => {
      for (const part of wrapDisplayText(text, Math.max(4, width - indent.length))) {
        detail.lines.push({ text: indent + part, tone });
      }
    };

    if (tools.length === 0) {
      detail.lines.push({ text: "  (none reported yet)", tone: "muted" });
    } else if (visible.length === 0) {
      for (const part of wrapDisplayText(`(no tools match "${query}")`, Math.max(4, width - 2))) {
        detail.lines.push({ text: `  ${part}`, tone: "muted" });
      }
    } else {
      for (const tool of visible) {
        const access = options.toolAccess?.(tool);
        const status = access?.status;
        const tone: Tone =
          status === "deny" || status === "policy deny" ? "error" : status === "ask" ? "warning" : "base";
        const bullet = `• ${tool.name}${status ? `  · ${status}` : ""}`;
        const wrapped = wrapDisplayText(bullet, Math.max(4, width - 2));
        wrapped.forEach((part, index) => {
          detail.lines.push({ text: `  ${part}`, tone, bold: index === 0 });
        });

        if (access?.policy?.effect === "deny") {
          const source = access.policy.source ? ` · ${fmtPath(access.policy.source)}` : "";
          pushIndented(`blocked by policy tool.use "${access.policy.rule.resource}"${source}`, "error");
        } else if (access?.serverPolicy?.effect === "deny") {
          const source = access.serverPolicy.source ? ` · ${fmtPath(access.serverPolicy.source)}` : "";
          pushIndented(`blocked by policy mcp.use "${access.serverPolicy.rule.resource}"${source}`, "error");
        }
        if (access?.permission.rule) {
          const rule = access.permission.rule;
          const tone: Tone = rule.effect === "deny" ? "error" : rule.effect === "ask" ? "warning" : "muted";
          pushIndented(
            `permission ${rule.effect} · rule "${rule.resource}" · ${fmtPath(rule.source)}`,
            tone,
          );
        }

        if (options.showToolDescriptions !== false) {
          const description = tool.description.replace(/\s+/g, " ").trim();
          if (description) {
            const clipped = description.length > 300 ? description.slice(0, 299).trimEnd() + "…" : description;
            pushIndented(clipped, "muted");
          }
        }
      }
    }
  } else if (options.toolsError) {
    detail.blank();
    detail.push("tools unavailable", "warning", true);
    detail.push(options.toolsError, "warning");
  }

  pushEntries(detail, "environment", server.environment);
  pushEntries(detail, "headers", server.headers);
  if (!server.oauth.enabled) {
    detail.blank();
    detail.push("oauth off", "muted");
  } else {
    pushEntries(detail, "oauth", server.oauth.entries);
  }

  if (server.overridden.length > 0) {
    detail.blank();
    detail.push(`overrides ${server.overridden.length} lower-precedence definition${server.overridden.length === 1 ? "" : "s"}`, "muted", true);
    for (const item of server.overridden) {
      detail.push(`  ${fmtPath(item.path)} (${item.scope})`, "muted");
    }
  }

  pushDiagnostics(
    detail,
    report.diagnostics,
    (diagnostic) =>
      diagnostic.code.startsWith("mcp.") &&
      diagnostic.entity === server.name &&
      diagnostic.code !== "mcp.overridden" &&
      diagnostic.code !== "mcp.disabled" &&
      diagnostic.code !== "mcp.policy.denied",
    "diagnostics",
  );

  return detail.lines;
}

export function skillDetailLines(
  skill: Skill,
  report: Report,
  width: number,
  fmtPath: PathFormatter,
): DisplayLine[] {
  const detail = createDetailBuilder(width);
  const badge = skillBadge(skill);

  detail.push(skill.id, "base", true);
  if (skill.name !== skill.id) detail.push(skill.name, "muted");
  detail.push(`${badge.symbol} ${badge.label}`, badge.tone);
  if (skill.policy) {
    const source = skill.policy.source ? ` · ${fmtPath(skill.policy.source)}` : "";
    detail.push(
      `policy ${skill.policy.effect}: ${skill.policy.rule.action} "${skill.policy.rule.resource}"${source}`,
      skill.policy.effect === "deny" ? "error" : "muted",
    );
  }

  detail.blank();
  if (skill.description) detail.push(skill.description, "base");
  else detail.push("(no description — the model will not see this skill)", "warning");

  detail.blank();
  detail.push(`path ${fmtPath(skill.path)}`, "muted");
  detail.push(`source ${fmtPath(skill.sourceRoot)} · ${skill.scope} · ${skill.origin} · ${skill.format}`, "muted");
  const rule = skill.permission.rule
    ? ` (last matching rule: skill "${skill.permission.rule.resource}" → ${skill.permission.rule.effect})`
    : "";
  detail.push(`permission ${skill.permission.effect}${rule}`, "muted");

  if (skill.shadowed.length > 0) {
    detail.blank();
    detail.push(`shadows ${skill.shadowed.length} lower-precedence definition${skill.shadowed.length === 1 ? "" : "s"}`, "muted", true);
    for (const shadow of skill.shadowed) {
      detail.push(`  ${fmtPath(shadow.path)} (${shadow.scope})`, "muted");
    }
  }

  pushDiagnostics(
    detail,
    report.diagnostics,
    (diagnostic) =>
      diagnostic.code.startsWith("skill.") &&
      diagnostic.entity === skill.id &&
      diagnostic.code !== "skill.shadowed" &&
      diagnostic.code !== "skill.autoinvoke.off" &&
      diagnostic.code !== "skill.permission.ask" &&
      diagnostic.code !== "skill.permission.denied" &&
      diagnostic.code !== "skill.policy.denied",
    "diagnostics",
  );

  detail.blank();
  detail.push("SKILL.md", "muted", true);
  pushMarkdownContent(detail, skill.content ?? "", width);

  return detail.lines;
}

export function agentDetailLines(
  agent: Agent,
  report: Report,
  width: number,
  fmtPath: PathFormatter,
): DisplayLine[] {
  const detail = createDetailBuilder(width);
  const badge = agentBadge(agent);

  detail.push(agent.id, "base", true);
  if (agent.name && agent.name !== agent.pathId) detail.push(`file id: ${agent.pathId}`, "muted");
  detail.push(`${badge.symbol} ${badge.label}`, badge.tone);

  detail.blank();
  if (agent.description) detail.push(agent.description, "base");
  else detail.push("(no description)", "warning");

  detail.blank();
  detail.push(`path ${fmtPath(agent.path)}`, "muted");
  detail.push(`source ${fmtPath(agent.sourceRoot)} · ${agent.scope} · ${agent.origin}`, "muted");
  const meta: string[] = [];
  if (agent.model) meta.push(`model ${agent.model}`);
  if (agent.steps !== undefined) meta.push(`steps ${agent.steps}`);
  if (agent.color) meta.push(`color ${agent.color}`);
  if (meta.length > 0) detail.push(meta.join(" · "), "muted");

  if (agent.permissions && agent.permissions.length > 0) {
    detail.blank();
    detail.push(`permissions (${agent.permissions.length})`, "muted", true);
    for (const rule of agent.permissions) {
      const tone: Tone = rule.effect === "deny" ? "error" : rule.effect === "ask" ? "warning" : "muted";
      detail.push(`  ${rule.action} ${rule.resource} → ${rule.effect}`, tone);
    }
  }

  if (agent.shadowed.length > 0) {
    detail.blank();
    detail.push(
      `shadows ${agent.shadowed.length} lower-precedence definition${agent.shadowed.length === 1 ? "" : "s"}`,
      "muted",
      true,
    );
    for (const shadow of agent.shadowed) {
      detail.push(`  ${fmtPath(shadow.path)} (${shadow.scope})`, "muted");
    }
  }

  pushDiagnostics(
    detail,
    report.diagnostics,
    (diagnostic) =>
      diagnostic.code.startsWith("agent.") &&
      diagnostic.entity === agent.id &&
      diagnostic.code !== "agent.shadowed" &&
      diagnostic.code !== "agent.hidden" &&
      diagnostic.code !== "agent.disabled",
    "diagnostics",
  );

  detail.blank();
  detail.push(agent.origin === "config" ? "agent definition (JSON)" : "agent markdown", "muted", true);
  pushMarkdownContent(detail, agent.content, width);

  return detail.lines;
}

export function diagnosticDetailLines(
  diagnostic: Diagnostic,
  width: number,
  fmtPath: PathFormatter,
): DisplayLine[] {
  const detail = createDetailBuilder(width);
  const badge = diagnosticBadge(diagnostic.level);

  detail.push(`${badge.label} · ${diagnostic.code}`, badge.tone, true);
  detail.blank();
  detail.push(diagnostic.message, "base");
  if (diagnostic.entity) {
    detail.blank();
    detail.push(`entity ${diagnostic.entity}`, "muted");
  }
  if (diagnostic.path) {
    detail.blank();
    detail.push(`path ${fmtPath(diagnostic.path)}`, "muted");
  }
  return detail.lines;
}

function pushIndented(
  detail: DetailBuilder,
  text: string,
  tone: Tone,
  width: number,
  indent = "  ",
  bold = false,
): void {
  for (const part of wrapDisplayText(text, Math.max(4, width - indent.length))) {
    detail.lines.push(bold ? { text: indent + part, tone, bold: true } : { text: indent + part, tone });
  }
}

export function pluginDetailLines(
  plugin: Plugin,
  report: Report,
  width: number,
  fmtPath: PathFormatter,
): DisplayLine[] {
  const detail = createDetailBuilder(width);
  const badge = pluginBadge(plugin);

  detail.push(plugin.id, "base", true);
  detail.push(`${badge.symbol} ${badge.label}`, badge.tone);
  if (plugin.error) detail.push(plugin.error, "error");
  if (plugin.updating) detail.push("updating…", "info");
  else if (plugin.outdated) detail.push("update available — check/update from actions (enter)", "warning");

  detail.blank();
  detail.push(`source ${plugin.sourceType} · ${plugin.sourceLabel}`, "muted");
  if (plugin.sourcePath) detail.push(`path ${fmtPath(plugin.sourcePath)}`, "muted");
  if (plugin.version) detail.push(`version ${plugin.version}`, "muted");
  detail.push(`features ${plugin.features.length > 0 ? plugin.features.join(", ") : "(none)"}`, "muted");
  detail.push(`origin ${plugin.origin}`, "muted");
  if (plugin.configPath) {
    detail.push(`config ${fmtPath(plugin.configPath)}${plugin.scope ? ` · ${plugin.scope}` : ""}`, "muted");
  }
  if (plugin.optionsKeys && plugin.optionsKeys.length > 0) {
    detail.push(`options ${plugin.optionsKeys.join(", ")}`, "muted");
  }

  if (plugin.shadowed && plugin.shadowed.length > 0) {
    detail.blank();
    detail.push(
      `shadows ${plugin.shadowed.length} lower-precedence declaration${plugin.shadowed.length === 1 ? "" : "s"}`,
      "muted",
      true,
    );
    for (const ref of plugin.shadowed) detail.push(`  ${fmtPath(ref.path)} (${ref.scope})`, "muted");
  }

  pushDiagnostics(
    detail,
    report.diagnostics,
    (diagnostic) => diagnostic.code.startsWith("plugin.") && diagnostic.entity === plugin.id,
    "diagnostics",
  );

  return detail.lines;
}

export function commandDetailLines(
  command: Command,
  report: Report,
  width: number,
  fmtPath: PathFormatter,
  runtimeAvailable = report.runtime.available,
): DisplayLine[] {
  const detail = createDetailBuilder(width);
  const badge = commandBadge(command, runtimeAvailable);

  detail.push(command.name, "base", true);
  detail.push(`${badge.symbol} ${badge.label}`, badge.tone);
  if (command.frontmatterError) detail.push(command.frontmatterError, "warning");

  detail.blank();
  if (command.description) detail.push(command.description, "base");
  else detail.push("(no description)", "warning");

  detail.blank();
  detail.push(`origin ${command.origin}${command.scope ? ` · scope ${command.scope}` : ""}`, "muted");
  if (command.path) detail.push(`path ${fmtPath(command.path)}`, "muted");
  const meta: string[] = [];
  if (command.agent) meta.push(`agent ${command.agent}`);
  if (command.model) meta.push(`model ${command.model}`);
  if (command.subagent !== undefined) meta.push(`subagent ${command.subagent}`);
  if (command.subtask !== undefined) meta.push(`subtask ${command.subtask}`);
  if (meta.length > 0) detail.push(meta.join(" · "), "muted");

  if (command.shadowed.length > 0) {
    detail.blank();
    detail.push(
      `shadows ${command.shadowed.length} lower-precedence definition${command.shadowed.length === 1 ? "" : "s"}`,
      "muted",
      true,
    );
    for (const shadow of command.shadowed) detail.push(`  ${fmtPath(shadow.path)} (${shadow.scope})`, "muted");
  }

  pushDiagnostics(
    detail,
    report.diagnostics,
    (diagnostic) =>
      diagnostic.code.startsWith("command.") &&
      diagnostic.entity === command.name &&
      diagnostic.code !== "command.shadowed",
    "diagnostics",
  );

  if (command.template !== "" || command.content) {
    detail.blank();
    detail.push(command.origin === "markdown" ? "command markdown" : "template", "muted", true);
    pushMarkdownContent(detail, command.origin === "markdown" && command.content ? command.content : command.template, width);
  } else if (command.origin === "runtime") {
    detail.blank();
    detail.push("built-in / runtime command (no template on disk)", "muted");
  }

  return detail.lines;
}

function pushDuplicateLines(detail: DetailBuilder, duplicates: readonly DuplicateEntry[], width: number, fmtPath: PathFormatter): void {
  if (duplicates.length === 0) {
    pushIndented(detail, "(none)", "muted", width);
    return;
  }
  for (const duplicate of duplicates) {
    pushIndented(detail, `${duplicate.kind} ${duplicate.name}`, "warning", width, "  ", true);
    for (const location of duplicate.locations) {
      const where = location.project ? fmtPath(location.project) : "global";
      pushIndented(detail, `${where} · ${fmtPath(location.path)} (${location.scope})`, "muted", width, "    ");
    }
  }
}

export function projectDetailLines(
  project: ProjectOverview,
  report: Report,
  width: number,
  fmtPath: PathFormatter,
): DisplayLine[] {
  const detail = createDetailBuilder(width);
  const badge = projectBadge(project);

  detail.push(project.name ?? project.directory, "base", true);
  detail.push(`${badge.symbol} ${badge.label}`, badge.tone);
  detail.push(`path ${fmtPath(project.directory)}`, "muted");
  if (!project.exists) detail.push("directory no longer exists", "warning");

  detail.blank();
  detail.push(`project config (${project.layers.length})`, "muted", true);
  if (project.layers.length === 0) pushIndented(detail, "(none)", "muted", width);
  else {
    for (const layer of project.layers) pushIndented(detail, `${fmtPath(layer.path)} (${layer.kind})`, "muted", width);
  }

  const baseline = report.crossProject.global;
  detail.blank();
  detail.push(
    `global baseline: ${baseline.mcp.length} MCP · ${baseline.skills.length} skills · ${baseline.agents.length} agents`,
    "muted",
    true,
  );
  if (baseline.mcp.length > 0) pushIndented(detail, `mcp: ${baseline.mcp.join(", ")}`, "muted", width);
  if (baseline.skills.length > 0) pushIndented(detail, `skills: ${baseline.skills.join(", ")}`, "muted", width);
  if (baseline.agents.length > 0) pushIndented(detail, `agents: ${baseline.agents.join(", ")}`, "muted", width);

  detail.blank();
  detail.push(`overrides global (${project.overrides.length})`, "muted", true);
  if (project.overrides.length === 0) pushIndented(detail, "(none)", "muted", width);
  else {
    for (const override of project.overrides) {
      pushIndented(detail, `${override.kind} ${override.name}`, "base", width, "  ", true);
      pushIndented(detail, `project ${fmtPath(override.winner.path)} (${override.winner.scope})`, "muted", width, "    ");
      for (const ref of override.overridden) {
        pushIndented(detail, `overrides ${fmtPath(ref.path)} (${ref.scope})`, "muted", width, "    ");
      }
    }
  }

  detail.blank();
  detail.push(`project additions (${project.additions.length})`, "muted", true);
  if (project.additions.length === 0) pushIndented(detail, "(none)", "muted", width);
  else {
    for (const addition of project.additions) {
      pushIndented(detail, `${addition.kind} ${addition.name} · ${fmtPath(addition.path)}`, "base", width);
    }
  }

  detail.blank();
  detail.push(`duplicates (${project.duplicates.length})`, "muted", true);
  pushDuplicateLines(detail, project.duplicates, width, fmtPath);

  return detail.lines;
}
