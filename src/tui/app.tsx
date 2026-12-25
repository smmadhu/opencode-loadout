import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TextAttributes, type InputRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import type { Plugin } from "@opencode/plugin/tui";
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Accessor } from "solid-js";

import { BackupError, listBackups, restoreBackup } from "../core/backups.ts";
import {
  addAgent,
  addCommand,
  addMcpServer,
  addSkill,
  editAgent,
  editCommand,
  editMcpServer,
  editSkill,
  mcpDefinitionFromInput,
  readMcpServerDefinition,
  removeAgent,
  removeCommand,
  removeMcpServer,
  removePluginFromConfig,
  removeSkill,
  setMcpDisabled,
  setPluginConfigEnabled,
  type EditResult,
  type FileChange,
} from "../core/edit.ts";
import { canonicalDirectory, mergeProjectList } from "../core/projects.ts";
import { buildReport } from "../core/report.ts";
import { redactText } from "../core/redact.ts";
import { buildToolAccessResolver } from "../core/tools.ts";
import type {
  Agent,
  Command,
  McpServer,
  Plugin as PluginInfo,
  ProjectOverview,
  Report,
  RuntimeInfo,
  RuntimePlugin,
  RuntimePluginSource,
  RuntimeProject,
  Skill,
} from "../core/types.ts";
import { LoadoutRpc } from "../rpc.ts";
import {
  agentDetailLines,
  buildAgentRows,
  buildCommandRows,
  buildDiagnosticRows,
  buildMcpRows,
  buildPluginRows,
  buildProjectRows,
  buildSkillRows,
  commandDetailLines,
  computeLayout,
  diagnosticDetailLines,
  filterTools,
  mcpDetailLines,
  mcpNamespace,
  moveIndex,
  normalizeTab,
  pluginDetailLines,
  projectDetailLines,
  skillDetailLines,
  summaryText,
  truncateText,
  windowDetail,
  windowStart,
  wrapDisplayText,
  type DisplayLine,
  type ListRow,
  type McpToolInfo,
  type Tab,
  type Tone,
} from "./view.ts";
import { shellJoin, shellSplit } from "./shell.ts";

type Theme = Plugin.Context["theme"];

interface ListController<T> {
  readonly index: Accessor<number>;
  readonly selected: Accessor<T | undefined>;
  move(delta: number, wrap?: boolean): void;
  set(index: number): void;
}

function createListController<T>(items: Accessor<readonly T[]>): ListController<T> {
  const [raw, setRaw] = createSignal(0);

  const index = createMemo(() => {
    const total = items().length;
    if (total <= 0) return 0;
    return Math.max(0, Math.min(raw(), total - 1));
  });

  const selected = createMemo(() => items()[index()]);

  return {
    index,
    selected,
    move(delta, wrap = true) {
      setRaw(moveIndex(index(), delta, items().length, wrap));
    },
    set(next) {
      setRaw(Math.max(0, next));
    },
  };
}

function scrollEvent(event: {
  scroll?: { direction?: string; delta?: number };
}): { direction: "up" | "down"; amount: number } | undefined {
  const direction = event.scroll?.direction;
  if (direction !== "up" && direction !== "down") return undefined;
  const delta = Math.abs(event.scroll?.delta ?? 1);
  const amount = Math.max(1, Math.min(8, Math.round(delta)));
  return { direction, amount };
}

function findExecutable(command: string): string | undefined {
  if (command.includes("/") || command.includes("\\")) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return fs.statSync(command).isFile() ? command : undefined;
    } catch {
      return undefined;
    }
  }
  const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // try next PATH entry
    }
  }
  return undefined;
}

/**
 * Pick the editor to hand a file to:
 *   1. $VISUAL, then $EDITOR (if the command exists)
 *   2. a common terminal editor found on PATH (nano, vim, nvim, vi, notepad)
 */
function resolveEditorCommand(): { command: string[]; label: string } | undefined {
  const configured = (process.env.VISUAL || process.env.EDITOR || "").trim();
  if (configured !== "") {
    const parts = shellSplit(configured);
    if (parts.length > 0 && parts[0] && findExecutable(parts[0])) {
      return { command: parts, label: configured };
    }
  }
  const candidates =
    process.platform === "win32" ? ["notepad"] : ["nano", "vim", "nvim", "vi"];
  for (const candidate of candidates) {
    const resolved = findExecutable(candidate);
    if (resolved) return { command: [resolved], label: `${candidate} (auto-detected)` };
  }
  return undefined;
}

function toneColor(theme: Theme, tone: Tone) {
  switch (tone) {
    case "muted":
      return theme.text.muted;
    case "faint":
      return theme.text.faint;
    case "success":
      return theme.text.feedback.success.base;
    case "warning":
      return theme.text.feedback.warning.base;
    case "error":
      return theme.text.feedback.error.base;
    case "info":
      return theme.text.feedback.info.base;
    default:
      return theme.text.base;
  }
}


interface DiffPreviewLine {
  text: string;
  tone: Tone;
  bold?: boolean;
}

function buildDiffPreviewLines(
  changes: readonly FileChange[],
  fmtPath: (target: string) => string,
  warnings: readonly string[],
  note?: string,
): DiffPreviewLine[] {
  const lines: DiffPreviewLine[] = [];
  for (const change of changes) {
    if (lines.length > 0) lines.push({ text: "", tone: "muted" });
    lines.push({
      text: `file ${fmtPath(change.file)}${change.created ? " (new)" : ""}`,
      tone: "base",
      bold: true,
    });
    if (!change.changed || change.diff.length === 0) {
      lines.push({ text: "  (no changes)", tone: "muted" });
    }
    for (const diffLine of change.diff) {
      const tone: Tone = diffLine.startsWith("+ ")
        ? "success"
        : diffLine.startsWith("- ")
          ? "error"
          : "muted";
      lines.push({ text: diffLine, tone });
    }
  }
  if (note) {
    if (lines.length > 0) lines.push({ text: "", tone: "muted" });
    lines.push({ text: note, tone: "muted" });
  }
  if (warnings.length > 0) {
    if (lines.length > 0) lines.push({ text: "", tone: "muted" });
    for (const warning of warnings) lines.push({ text: `! ${warning}`, tone: "warning" });
  }
  return lines;
}

function DiffConfirmDialog(props: {
  context: Plugin.Context;
  title: string;
  summary: string;
  note?: string;
  warnings: readonly string[];
  changes: readonly FileChange[];
  confirmLabel: string;
  fmtPath: (target: string) => string;
  onResolve: (confirmed: boolean) => void;
}) {
  const context = props.context;
  const theme = context.theme;
  const dimensions = useTerminalDimensions();
  const [scroll, setScroll] = createSignal(0);

  const width = () => Math.max(20, Math.min(96, Math.floor(dimensions().width * 0.62)));
  const rawLines = createMemo<DiffPreviewLine[]>(() =>
    buildDiffPreviewLines(props.changes, props.fmtPath, props.warnings, props.note),
  );
  const wrapped = createMemo<DiffPreviewLine[]>(() => {
    const max = width();
    const out: DiffPreviewLine[] = [];
    for (const line of rawLines()) {
      if (line.text === "") {
        out.push(line);
        continue;
      }
      const leading = /^\s*/.exec(line.text)![0];
      const body = line.text.slice(leading.length);
      const parts = wrapDisplayText(body, Math.max(8, max - leading.length));
      parts.forEach((part, index) => {
        out.push({ ...line, text: leading + part, bold: line.bold && index === 0 });
      });
    }
    return out;
  });
  const rows = () => Math.max(4, Math.min(16, Math.floor(dimensions().height * 0.45)));
  const view = createMemo(() => windowDetail(wrapped(), scroll(), rows()));
  const maxScroll = () => Math.max(0, wrapped().length - rows());

  const move = (delta: number) => {
    setScroll((value) => Math.max(0, Math.min(maxScroll(), value + delta)));
  };
  const confirm = () => props.onResolve(true);
  const cancel = () => props.onResolve(false);

  context.keymap.layer(() => ({
    mode: "modal",
    commands: [
      { bind: "return,y", title: "Confirm change", group: "Loadout", run: confirm },
      { bind: "escape,n", title: "Cancel change", group: "Loadout", run: cancel },
      { bind: "up,k", title: "Scroll diff up", group: "Loadout", run: () => move(-1) },
      { bind: "down,j", title: "Scroll diff down", group: "Loadout", run: () => move(1) },
      { bind: "pageup,ctrl+u", title: "Scroll diff up a page", group: "Loadout", run: () => move(-rows()) },
      { bind: "pagedown,ctrl+d", title: "Scroll diff down a page", group: "Loadout", run: () => move(rows()) },
      { bind: "home", title: "Top of diff", group: "Loadout", run: () => setScroll(0) },
      { bind: "end", title: "Bottom of diff", group: "Loadout", run: () => setScroll(maxScroll()) },
    ],
  }));

  return (
    <box flexDirection="column" width="100%" paddingLeft={1} paddingRight={1}>
      <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
        {props.title}
      </text>
      <text fg={theme.text.muted} wrapMode="word">
        {props.summary}
      </text>
      <box height={1} />
      <box flexDirection="column" height={rows()}>
        <For each={view().lines}>
          {(line) => (
            <text
              fg={toneColor(theme, line.tone)}
              attributes={line.bold ? TextAttributes.BOLD : undefined}
              wrapMode="none"
            >
              {line.text === "" ? " " : line.text}
            </text>
          )}
        </For>
      </box>
      <box height={1} flexDirection="row" justifyContent="space-between">
        <text fg={theme.text.faint} wrapMode="none">
          {view().maxOffset > 0
            ? `${view().offset + 1}–${view().offset + view().lines.length} of ${wrapped().length} · ↑↓/jk scroll`
            : " "}
        </text>
        <box flexDirection="row" gap={2}>
          <box onMouseDown={cancel} paddingLeft={1} paddingRight={1}>
            <text fg={theme.text.muted} wrapMode="none">
              Cancel (esc)
            </text>
          </box>
          <box
            onMouseDown={confirm}
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={theme.background.action.primary.focused}
          >
            <text fg={theme.text.action.primary.focused} wrapMode="none">
              {props.confirmLabel} (enter)
            </text>
          </box>
        </box>
      </box>
    </box>
  );
}

function showDiffConfirm(options: {
  context: Plugin.Context;
  title: string;
  summary: string;
  note?: string;
  warnings: readonly string[];
  changes: readonly FileChange[];
  confirmLabel: string;
  fmtPath: (target: string) => string;
}): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      options.context.ui.dialog.clear();
      resolve(value);
    };
    options.context.ui.dialog.show(
      () => (
        <DiffConfirmDialog
          context={options.context}
          title={options.title}
          summary={options.summary}
          note={options.note}
          warnings={options.warnings}
          changes={options.changes}
          confirmLabel={options.confirmLabel}
          fmtPath={options.fmtPath}
          onResolve={finish}
        />
      ),
      () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      },
    );
    options.context.ui.dialog.set({ size: "large", centered: true });
  });
}

function TextViewerDialog(props: {
  context: Plugin.Context;
  title: string;
  subtitle: string;
  text: string;
  onClose: () => void;
}) {
  const context = props.context;
  const theme = context.theme;
  const dimensions = useTerminalDimensions();
  const [scroll, setScroll] = createSignal(0);

  const width = () => Math.max(20, Math.min(96, Math.floor(dimensions().width * 0.62)));
  const wrapped = createMemo<DiffPreviewLine[]>(() => {
    const max = width();
    const out: DiffPreviewLine[] = [];
    for (const raw of props.text.replace(/\r\n?/g, "\n").split("\n")) {
      if (raw.trim() === "") {
        out.push({ text: "", tone: "muted" });
        continue;
      }
      const leading = /^\s*/.exec(raw)![0];
      const body = raw.slice(leading.length);
      const indent = leading.length > Math.max(0, max - 12) ? "" : leading;
      for (const part of wrapDisplayText(body, Math.max(4, max - indent.length))) {
        out.push({ text: indent + part, tone: "base" });
      }
    }
    return out.length > 0 ? out : [{ text: "", tone: "muted" }];
  });
  const rows = () => Math.max(4, Math.min(16, Math.floor(dimensions().height * 0.45)));
  const view = createMemo(() => windowDetail(wrapped(), scroll(), rows()));
  const maxScroll = () => Math.max(0, wrapped().length - rows());
  const move = (delta: number) => setScroll((value) => Math.max(0, Math.min(maxScroll(), value + delta)));

  context.keymap.layer(() => ({
    mode: "modal",
    commands: [
      { bind: "escape,return,q", title: "Close viewer", group: "Loadout", run: props.onClose },
      { bind: "up,k", title: "Scroll up", group: "Loadout", run: () => move(-1) },
      { bind: "down,j", title: "Scroll down", group: "Loadout", run: () => move(1) },
      { bind: "pageup,ctrl+u", title: "Page up", group: "Loadout", run: () => move(-rows()) },
      { bind: "pagedown,ctrl+d", title: "Page down", group: "Loadout", run: () => move(rows()) },
      { bind: "home", title: "Top", group: "Loadout", run: () => setScroll(0) },
      { bind: "end", title: "Bottom", group: "Loadout", run: () => setScroll(maxScroll()) },
    ],
  }));

  return (
    <box flexDirection="column" width="100%" paddingLeft={1} paddingRight={1}>
      <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
        {props.title}
      </text>
      <text fg={theme.text.muted} wrapMode="none" truncate>
        {props.subtitle}
      </text>
      <box height={1} />
      <box flexDirection="column" height={rows()}>
        <For each={view().lines}>
          {(line) => (
            <text fg={toneColor(theme, line.tone)} wrapMode="none">
              {line.text === "" ? " " : line.text}
            </text>
          )}
        </For>
      </box>
      <box height={1} flexDirection="row" justifyContent="space-between">
        <text fg={theme.text.faint} wrapMode="none">
          {view().maxOffset > 0
            ? `${view().offset + 1}–${view().offset + view().lines.length} of ${wrapped().length} · ↑↓/jk scroll`
            : " "}
        </text>
        <box onMouseDown={props.onClose} paddingLeft={1} paddingRight={1}>
          <text fg={theme.text.muted} wrapMode="none">
            Close (esc)
          </text>
        </box>
      </box>
    </box>
  );
}

function showTextViewer(options: {
  context: Plugin.Context;
  title: string;
  subtitle: string;
  text: string;
}): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      options.context.ui.dialog.clear();
      resolve();
    };
    options.context.ui.dialog.show(
      () => (
        <TextViewerDialog
          context={options.context}
          title={options.title}
          subtitle={options.subtitle}
          text={options.text}
          onClose={finish}
        />
      ),
      () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      },
    );
    options.context.ui.dialog.set({ size: "large", centered: true });
  });
}

export function LoadoutPage(props: {
  context: Plugin.Context;
  initialTab?: Tab;
  initialProjectDir?: string;
  onClose: () => void;
}) {
  const context = props.context;
  const theme = context.theme;
  const dimensions = useTerminalDimensions();
  const fmtPath = (target: string) => context.ui.format.path(target);

  const baseLocation = context.location ?? context.data.location.default();
  // The data store keys locations by [directory, workspaceID]; the server
  // publishes public refs without workspaceID, so query by directory only.
  const [projectDir, setProjectDir] = createSignal(props.initialProjectDir ?? baseLocation.directory);
  const location = () => ({ directory: projectDir() });
  // Projects seen as current/visited stay listed even when the runtime project
  // registry omits them or a jump is still refreshing the registry.
  const [knownProjects, setKnownProjects] = createSignal<RuntimeProject[]>([{ directory: projectDir() }]);
  const [recentProjects, setRecentProjects] = createSignal<string[]>([]);

  const [tab, setTab] = createSignal<Tab>(normalizeTab(props.initialTab));
  const [mcpFilter, setMcpFilter] = createSignal("");
  const [skillFilter, setSkillFilter] = createSignal("");
  const [agentFilter, setAgentFilter] = createSignal("");
  const [pluginFilter, setPluginFilter] = createSignal("");
  const [commandFilter, setCommandFilter] = createSignal("");
  const [projectFilter, setProjectFilter] = createSignal("");
  const [onlyProjectsWithOverrides, setOnlyProjectsWithOverrides] = createSignal(false);
  const [doctorFilter, setDoctorFilter] = createSignal("");
  const [toolFilter, setToolFilter] = createSignal("");
  const [livePlugins, setLivePlugins] = createSignal<RuntimePlugin[] | undefined>();
  const [pluginsLoaded, setPluginsLoaded] = createSignal(false);
  const [liveProjects, setLiveProjects] = createSignal<RuntimeProject[] | undefined>();
  const [projectsLoaded, setProjectsLoaded] = createSignal(false);
  const [showToolDescriptions, setShowToolDescriptions] = createSignal(true);
  const [searchTarget, setSearchTarget] = createSignal<"list" | "tools" | undefined>();
  const [toolsError, setToolsError] = createSignal<string | undefined>();
  let searchInput: InputRenderable | undefined;
  let popSearchMode: (() => void) | undefined;
  const [tick, setTick] = createSignal(0);
  const [syncing, setSyncing] = createSignal(false);
  const [syncedAt, setSyncedAt] = createSignal<Date | undefined>();
  const [disposed, setDisposed] = createSignal(false);
  const [detailScroll, setDetailScroll] = createSignal(0);
  const [mcpTools, setMcpTools] = createSignal<Record<string, { tools: McpToolInfo[] }> | undefined>(undefined);
  let toolsTimer: ReturnType<typeof setTimeout> | undefined;

  // Reactive live state from the TUI data store.
  const liveServers = createMemo(() => context.data.location.mcp.server.list(location()));
  const liveSkills = createMemo(() => context.data.location.skill.list(location()));
  const liveCommands = createMemo(() => context.data.location.command.list(location()));

  const liveRuntime = createMemo<RuntimeInfo>(() => {
    const servers = liveServers();
    const skills = liveSkills();
    const commands = liveCommands();
    const plugins = livePlugins();
    const projects = liveProjects();
    return {
      available: servers !== undefined,
      location: projectDir(),
      servers: (servers ?? []).map((server) => ({
        name: server.name,
        title: server.title,
        status: {
          status: server.status.status,
          error: "error" in server.status && server.status.error ? redactText(server.status.error) : undefined,
        },
      })),
      skills: (skills ?? []).map((skill) => ({
        id: skill.id,
        name: skill.name,
        path: skill.path,
        autoinvoke: skill.autoinvoke,
      })),
      skillsLoaded: skills !== undefined,
      ...(commands !== undefined
        ? {
            commands: commands.map((command) => ({
              name: command.name,
              ...(command.description ? { description: command.description } : {}),
            })),
            commandsLoaded: true,
          }
        : { commands: [], commandsLoaded: false }),
      ...(pluginsLoaded()
        ? { plugins: plugins ?? [], pluginsLoaded: true }
        : { plugins: [], pluginsLoaded: false }),
      projects: mergeProjectList([projects, knownProjects()]),
      projectsLoaded: true,
    };
  });

  // Disk + config report; re-read on refresh/manual tick or config/skill events.
  const report = createMemo<Report>(() => {
    tick();
    return buildReport({ projectDir: projectDir(), runtime: liveRuntime() });
  });

  const syncLists = async () => {
    if (disposed()) return;
    setSyncing(true);
    try {
      const target = location();
      await Promise.allSettled([
        context.data.location.sync(target),
        context.data.location.mcp.server.sync(target),
        context.data.location.skill.sync(target),
      ]);
      if (!disposed()) setSyncedAt(new Date());
    } finally {
      if (!disposed()) setSyncing(false);
    }
  };

  const loadTools = async () => {
    try {
      const result = (await context.client
        .rpc(LoadoutRpc)
        .mcpTools({}, { location: { directory: projectDir() } })) as {
        servers: Record<string, { tools: McpToolInfo[] }>;
      };
      if (!disposed()) {
        setMcpTools(result.servers);
        setToolsError(undefined);
      }
    } catch (error) {
      if (!disposed()) {
        setMcpTools(undefined);
        const message = error instanceof Error ? error.message : String(error);
        const hint = /rpc is unavailable|rpc\.unavailable|unknown method|not found|not registered/i.test(message)
          ? ' — run "opencode service restart" to load the server plugin'
          : "";
        setToolsError(`MCP tools could not be loaded: ${message}${hint}`);
      }
    }
  };

  const loadPluginsAndProjects = async () => {
    if (disposed()) return;
    try {
      const result = await context.client.plugin.list({ location: { directory: projectDir() } });
      if (!disposed()) {
        const plugins: RuntimePlugin[] = result.data.map((plugin) => {
          const source: RuntimePluginSource = { type: plugin.source.type };
          if (plugin.source.type === "package") {
            source.target = plugin.source.target;
            if (plugin.source.version) source.version = plugin.source.version;
            if (plugin.source.outdated === true) source.outdated = true;
            if (plugin.source.updating === true) source.updating = true;
          } else if (plugin.source.type === "local") {
            source.path = plugin.source.path;
          }
          const features: Record<string, boolean> = {};
          for (const [key, value] of Object.entries(plugin.features ?? {})) {
            if (value === true) features[key] = true;
          }
          const state: RuntimePlugin["state"] =
            plugin.state.status === "failed"
              ? {
                  status: "failed",
                  error: redactText(plugin.state.error),
                  ...(plugin.state.ref ? { ref: plugin.state.ref } : {}),
                }
              : { status: plugin.state.status };
          return {
            ...(plugin.id ? { id: plugin.id } : {}),
            source,
            features,
            state,
          };
        });
        setLivePlugins(plugins);
        setPluginsLoaded(true);
      }
    } catch {
      if (!disposed()) {
        setLivePlugins(undefined);
        setPluginsLoaded(false);
      }
    }
    try {
      const projects = await context.client.project.list();
      if (!disposed()) {
        const list = projects.map((project) => ({ directory: project.canonical }));
        setLiveProjects(list);
        setKnownProjects((previous) => mergeProjectList([list, previous]));
        setProjectsLoaded(true);
      }
    } catch {
      if (!disposed()) {
        setLiveProjects(undefined);
        setProjectsLoaded(false);
      }
    }
  };

  const scheduleToolsReload = () => {
    if (toolsTimer) clearTimeout(toolsTimer);
    toolsTimer = setTimeout(() => {
      toolsTimer = undefined;
      void loadTools();
    }, 1200);
  };

  const refresh = () => {
    setTick((value) => value + 1);
    void syncLists();
    void loadTools();
    void loadPluginsAndProjects();
  };

  let toolsRetry: ReturnType<typeof setTimeout> | undefined;

  onMount(() => {
    void syncLists();
    void loadTools();
    void loadPluginsAndProjects();
    // The server plugin part may finish loading just after the location boots.
    toolsRetry = setTimeout(() => {
      toolsRetry = undefined;
      if (mcpTools() === undefined) void loadTools();
    }, 2500);
  });

  const unsubscribers = [
    context.data.on("config.updated", () => {
      setTick((value) => value + 1);
      void syncLists();
      void loadPluginsAndProjects();
    }),
    context.data.on("skill.updated", () => {
      setTick((value) => value + 1);
    }),
    context.data.on("mcp.status.changed", () => {
      scheduleToolsReload();
    }),
    context.data.on("plugin.updated", () => {
      void loadPluginsAndProjects();
    }),
  ];

  onCleanup(() => {
    setDisposed(true);
    if (toolsTimer) clearTimeout(toolsTimer);
    if (toolsRetry) clearTimeout(toolsRetry);
    popSearchMode?.();
    for (const unsubscribe of unsubscribers) unsubscribe();
  });

  const toolCounts = createMemo<Record<string, number> | undefined>(() => {
    const servers = mcpTools();
    if (!servers) return undefined;
    const counts: Record<string, number> = {};
    for (const [name, entry] of Object.entries(servers)) counts[name] = entry.tools.length;
    return counts;
  });

  const toolAccessResolver = createMemo(() => {
    tick();
    return buildToolAccessResolver({ projectDir: projectDir() });
  });

  const mcpRows = createMemo(() => buildMcpRows(report(), mcpFilter(), toolCounts()));
  const skillRows = createMemo(() => buildSkillRows(report(), skillFilter()));
  const agentRows = createMemo(() => buildAgentRows(report(), agentFilter()));
  const pluginRows = createMemo(() => buildPluginRows(report(), pluginFilter()));
  const commandRows = createMemo(() => buildCommandRows(report(), commandFilter()));
  const projectRows = createMemo(() => {
    const rows = buildProjectRows(report(), projectFilter(), fmtPath, onlyProjectsWithOverrides());
    const recent = recentProjects().map(canonicalDirectory);
    if (recent.length === 0) return rows;
    const rank = (directory: string) => {
      const index = recent.indexOf(canonicalDirectory(directory));
      return index === -1 ? recent.length : index;
    };
    // Keep the current project first, then previously visited projects, then the
    // existing weight/alphabetical order (stable sort preserves remaining order).
    return [...rows].sort((a, b) => {
      if (a.project.isCurrent !== b.project.isCurrent) return a.project.isCurrent ? -1 : 1;
      return rank(a.project.directory) - rank(b.project.directory);
    });
  });
  const diagnosticRows = createMemo(() => buildDiagnosticRows(report(), fmtPath, doctorFilter()));

  const mcpController = createListController(mcpRows);
  const skillController = createListController(skillRows);
  const agentController = createListController(agentRows);
  const pluginController = createListController(pluginRows);
  const commandController = createListController(commandRows);
  const projectController = createListController(projectRows);
  const diagnosticController = createListController(diagnosticRows);

  const activeController = () => {
    switch (tab()) {
      case "mcp":
        return mcpController;
      case "skills":
        return skillController;
      case "agents":
        return agentController;
      case "plugins":
        return pluginController;
      case "commands":
        return commandController;
      case "projects":
        return projectController;
      default:
        return diagnosticController;
    }
  };

  const activeRows = createMemo<readonly ListRow[]>(() => {
    switch (tab()) {
      case "mcp":
        return mcpRows();
      case "skills":
        return skillRows();
      case "agents":
        return agentRows();
      case "plugins":
        return pluginRows();
      case "commands":
        return commandRows();
      case "projects":
        return projectRows();
      default:
        return diagnosticRows();
    }
  });

  const activeFilter = () => {
    switch (tab()) {
      case "mcp":
        return mcpFilter();
      case "skills":
        return skillFilter();
      case "agents":
        return agentFilter();
      case "plugins":
        return pluginFilter();
      case "commands":
        return commandFilter();
      case "projects":
        return projectFilter();
      default:
        return doctorFilter();
    }
  };

  const layout = createMemo(() => computeLayout(dimensions().width, dimensions().height));

  const windowed = createMemo(() => {
    const rows = activeRows();
    const start = windowStart(activeController().index(), rows.length, layout().listRows);
    return {
      start,
      items: rows.slice(start, start + layout().listRows),
      total: rows.length,
    };
  });

  const titleWidth = createMemo(() => {
    const maxTitle = activeRows().reduce((max, row) => Math.max(max, row.title.length), 4);
    const cap = Math.max(8, Math.min(30, layout().listWidth - 24));
    return Math.min(maxTitle, cap);
  });

  const detailLines = createMemo<DisplayLine[]>(() => {
    const width = layout().detailInnerWidth;

    if (tab() === "mcp") {
      const row = mcpController.selected();
      if (!row) {
        return [{ text: mcpFilter() ? "No matches — x clears the filter." : "No MCP servers configured.", tone: "muted" }];
      }
      const tools = mcpTools()?.[mcpNamespace(row.server.name)]?.tools;
      return mcpDetailLines(row.server, report(), width, fmtPath, tools, {
        toolQuery: toolFilter(),
        showToolDescriptions: showToolDescriptions(),
        toolAccess: (tool) => toolAccessResolver()(row.server.name, tool.name),
        toolsError:
          mcpTools() === undefined
            ? toolsError()
            : tools === undefined
              ? "No tool catalog reported for this server yet."
              : undefined,
      });
    }

    if (tab() === "skills") {
      const row = skillController.selected();
      if (!row) return [{ text: skillFilter() ? "No matches — x clears the filter." : "No skills found.", tone: "muted" }];
      return skillDetailLines(row.skill, report(), width, fmtPath);
    }

    if (tab() === "agents") {
      const row = agentController.selected();
      if (!row) return [{ text: agentFilter() ? "No matches — x clears the filter." : "No agents found.", tone: "muted" }];
      return agentDetailLines(row.agent, report(), width, fmtPath);
    }

    if (tab() === "plugins") {
      const row = pluginController.selected();
      if (!row) return [{ text: pluginFilter() ? "No matches — x clears the filter." : "No plugins found.", tone: "muted" }];
      return pluginDetailLines(row.plugin, report(), width, fmtPath);
    }

    if (tab() === "commands") {
      const row = commandController.selected();
      if (!row) return [{ text: commandFilter() ? "No matches — x clears the filter." : "No commands found.", tone: "muted" }];
      return commandDetailLines(row.command, report(), width, fmtPath, report().runtime.available);
    }

    if (tab() === "projects") {
      const row = projectController.selected();
      if (!row) return [{ text: projectFilter() ? "No matches — x clears the filter." : "No projects found.", tone: "muted" }];
      return projectDetailLines(row.project, report(), width, fmtPath);
    }

    const row = diagnosticController.selected();
    if (!row) {
      return [
        {
          text: doctorFilter() ? "No matches — x clears the filter." : "No diagnostics — all good.",
          tone: doctorFilter() ? "muted" : "success",
        },
      ];
    }
    return diagnosticDetailLines(row.diagnostic, width, fmtPath);
  });

  const mcpDetailTitle = () => {
    const row = mcpController.selected();
    if (!row) return "MCP server details";
    const tools = mcpTools()?.[mcpNamespace(row.server.name)]?.tools;
    if (tools === undefined) return "MCP server details";
    const query = toolFilter().trim();
    if (query !== "") {
      const visible = filterTools(tools, query).length;
      return `MCP server details · ${visible}/${tools.length} tools`;
    }
    return `MCP server details · ${tools.length} tool${tools.length === 1 ? "" : "s"}`;
  };

  const detailView = createMemo(() => windowDetail(detailLines(), detailScroll(), layout().detailRows));

  const detailPosition = () => {
    const view = detailView();
    if (view.maxOffset <= 0) return "";
    return `${view.offset + 1}–${view.offset + view.lines.length} of ${detailLines().length}`;
  };

  const scrollDetail = (direction: "up" | "down", amount: number) => {
    const max = detailView().maxOffset;
    setDetailScroll((value) => Math.max(0, Math.min(max, value + (direction === "down" ? amount : -amount))));
  };

  createEffect(() => {
    tab();
    activeFilter();
    activeController().selected();
    setDetailScroll(0);
  });

  let lastMcpServer: string | undefined;
  createEffect(() => {
    const name = mcpController.selected()?.server.name;
    if (name !== lastMcpServer) {
      lastMcpServer = name;
      setToolFilter("");
    }
  });

  // --- edits -------------------------------------------------------------
  const editBase = {
    get projectDir() {
      return projectDir();
    },
  };

  const runEdit = (action: () => EditResult) => {
    let result: EditResult;
    try {
      result = action();
    } catch (error) {
      context.ui.toast.show({
        title: "Loadout failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
        duration: 7000,
      });
      return;
    }

    if (result.changes.every((change) => !change.changed)) {
      context.ui.toast.show({ title: "Loadout", message: result.summary, variant: "info", duration: 3000 });
    } else {
      setTick((value) => value + 1);
      void syncLists();
      void loadTools();
      void loadPluginsAndProjects();
      scheduleToolsReload();
      context.ui.toast.show({ title: "Loadout", message: result.summary, variant: "success", duration: 4500 });
    }
    for (const warning of result.warnings) {
      context.ui.toast.show({ title: "Heads up", message: warning, variant: "warning", duration: 6500 });
    }
  };

  const previewAndRun = async (
    title: string,
    action: (dryRun: boolean) => EditResult,
    options: { confirmLabel?: string; note?: string } = {},
  ): Promise<void> => {
    let preview: EditResult;
    try {
      preview = action(true);
    } catch (error) {
      context.ui.toast.show({
        title: "Loadout failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
        duration: 7000,
      });
      return;
    }
    if (preview.changes.every((change) => !change.changed)) {
      context.ui.toast.show({ title: "Loadout", message: preview.summary, variant: "info", duration: 3000 });
      for (const warning of preview.warnings) {
        context.ui.toast.show({ title: "Heads up", message: warning, variant: "warning", duration: 6500 });
      }
      return;
    }

    const ok = await showDiffConfirm({
      context,
      title,
      summary: preview.summary,
      note: options.note ?? "A backup is saved before writing; press u to undo the last change.",
      warnings: preview.warnings,
      changes: preview.changes,
      confirmLabel: options.confirmLabel ?? "Apply",
      fmtPath: context.ui.format.path,
    });
    if (!ok) return;
    runEdit(() => action(false));
  };

  const runtimeActionOptions = (server: McpServer): Array<{ title: string; value: string; description?: string }> => {
    if (server.disabled) return [];
    const status = server.runtimeStatus?.status;
    if (status === "connected") {
      return [
        {
          title: "Disconnect (runtime)",
          value: "disconnect",
          description: "Stop the running connection; config is unchanged",
        },
        { title: "Reconnect", value: "reconnect", description: "Disconnect, then connect again" },
      ];
    }
    if (status === "failed") {
      return [
        { title: "Retry connection", value: "reconnect", description: "Try connecting this server again" },
        { title: "Disconnect (runtime)", value: "disconnect", description: "Stop the failed runtime connection" },
      ];
    }
    if (status === "needs_auth") {
      return [
        {
          title: "Sign in (use /mcps)",
          value: "signin",
          description: `Run /mcps or "opencode mcp auth ${server.name}"`,
        },
        { title: "Retry connection", value: "reconnect", description: "Try connecting again after signing in" },
      ];
    }
    if (status === "pending") {
      return [
        { title: "Disconnect (runtime)", value: "disconnect", description: "Cancel the pending connection" },
      ];
    }
    return [
      {
        title: "Connect (runtime)",
        value: "connect",
        description: "Start this server in the running OpenCode service",
      },
    ];
  };

  const runRuntimeAction = async (server: McpServer, action: "connect" | "disconnect" | "reconnect") => {
    const mcpApi = context.client.experimental?.mcp ?? context.client.mcp;
    const request = { server: server.name, location: { directory: projectDir() } };
    try {
      if (action === "disconnect" || action === "reconnect") {
        try {
          await mcpApi.disconnect(request);
        } catch (error) {
          if (action === "disconnect") throw error;
        }
      }
      if (action === "connect" || action === "reconnect") await mcpApi.connect(request);
      const message =
        action === "disconnect"
          ? `Disconnected "${server.name}".`
          : action === "reconnect"
            ? `Reconnected "${server.name}".`
            : `Connecting "${server.name}"…`;
      context.ui.toast.show({ title: "Loadout", message, variant: "success", duration: 4000 });
      setTick((value) => value + 1);
      await syncLists();
      scheduleToolsReload();
      void loadTools();
    } catch (error) {
      context.ui.toast.show({
        title: "Loadout failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
        duration: 7000,
      });
    }
  };

  const editMcpServerFlow = async (server: McpServer) => {
    const raw = readMcpServerDefinition({ ...editBase, name: server.name });
    if (!raw) {
      context.ui.toast.show({
        title: "Loadout failed",
        message: `Could not read the definition of "${server.name}".`,
        variant: "error",
      });
      return;
    }

    const isRemote = raw.definition.type === "remote";
    const rawCommand = Array.isArray(raw.definition.command)
      ? raw.definition.command.filter((part): part is string => typeof part === "string")
      : [];
    const current = isRemote
      ? typeof raw.definition.url === "string"
        ? raw.definition.url
        : ""
      : shellJoin(rawCommand);

    const value = await context.ui.dialog.prompt({
      title: isRemote ? `Edit URL for ${server.name}` : `Edit command for ${server.name}`,
      description: isRemote
        ? "Streamable HTTP endpoint."
        : "Executable and arguments; quote arguments that contain spaces.",
      placeholder: isRemote ? "https://example.com/mcp" : "npx -y some-mcp-server",
      value: current,
    });
    if (value === undefined) return;
    const trimmed = value.trim();
    if (trimmed === "") {
      context.ui.toast.show({
        title: "Loadout",
        message: isRemote ? "URL cannot be empty." : "Command cannot be empty.",
        variant: "warning",
      });
      return;
    }

    const definition = structuredClone(raw.definition);
    if (isRemote) {
      definition.type = "remote";
      definition.url = trimmed;
      delete definition.command;
      delete definition.cwd;
    } else {
      const command = shellSplit(trimmed);
      if (command.length === 0) return;
      definition.type = "local";
      definition.command = command;
      delete definition.url;
    }

    await previewAndRun(
      "Edit MCP server",
      (dryRun) => editMcpServer({ ...editBase, name: server.name, definition, dryRun }),
      { confirmLabel: "Save" },
    );
  };

  const openMcpActions = (server: McpServer) => {
    const options = [
      ...runtimeActionOptions(server),
      {
        title: server.disabled ? "Enable server" : "Disable server",
        value: "toggle",
        description: server.disabled
          ? "Remove disabled: true (reconnects automatically)"
          : "Set disabled: true (stays configured, not connected)",
      },
      {
        title: server.type === "remote" ? "Edit URL…" : "Edit command…",
        value: "edit",
        description: "Other fields (env, headers, timeouts) are kept",
      },
      {
        title: "Filter tools…",
        value: "filter-tools",
        description: "Search tool names and descriptions in the details pane (f)",
      },
      {
        title: showToolDescriptions() ? "Hide tool descriptions" : "Show tool descriptions",
        value: "toggle-tool-desc",
        description: "Collapse or expand tool descriptions in the details pane (c)",
      },
      {
        title: "Remove server",
        value: "remove",
        description: `Delete from ${context.ui.format.path(server.source.path)}`,
      },
      { title: "Close", value: "close" },
    ];

    void context.ui.dialog
      .select<string>({ title: `MCP server: ${server.name}`, options })
      .then(async (choice) => {
        if (choice === "connect" || choice === "disconnect" || choice === "reconnect") {
          await runRuntimeAction(server, choice);
          return;
        }
        if (choice === "signin") {
          context.ui.toast.show({
            title: "Sign in",
            message: `Run /mcps in OpenCode or "opencode mcp auth ${server.name}" to sign in.`,
            variant: "info",
            duration: 7000,
          });
          return;
        }
        if (choice === "filter-tools") {
          openSearch("tools");
          return;
        }
        if (choice === "toggle-tool-desc") {
          toggleToolDescriptions();
          return;
        }
        if (choice === "toggle") {
          const disabled = server.disabled;
          await previewAndRun(
            disabled ? "Enable MCP server" : "Disable MCP server",
            (dryRun) => setMcpDisabled({ ...editBase, name: server.name, disabled: !disabled, dryRun }),
            { confirmLabel: disabled ? "Enable" : "Disable" },
          );
          return;
        }
        if (choice === "edit") {
          await editMcpServerFlow(server);
          return;
        }
        if (choice === "remove") {
          await previewAndRun(
            "Remove MCP server",
            (dryRun) => removeMcpServer({ ...editBase, name: server.name, dryRun }),
            { confirmLabel: "Remove" },
          );
        }
      })
      .catch((error: unknown) => {
        context.ui.toast.show({
          title: "Loadout failed",
          message: error instanceof Error ? error.message : String(error),
          variant: "error",
        });
      });
  };

  const addMcpWizard = () => {
    void (async () => {
      const scope = await context.ui.dialog.select<"global" | "project">({
        title: "Add MCP server — scope",
        options: [
          { title: "Project", value: "project", description: "Write to this project's opencode config" },
          { title: "Global", value: "global", description: "Write to the global opencode config" },
        ],
      });
      if (!scope) return;

      const template = await context.ui.dialog.select<string>({
        title: "Add MCP server — template",
        options: [
          { title: "Context7", value: "context7", description: "Remote docs server · https://mcp.context7.com/mcp" },
          { title: "Sentry", value: "sentry", description: "Remote · https://mcp.sentry.dev/mcp (OAuth sign-in)" },
          { title: "Custom remote (URL)", value: "remote", description: "Streamable HTTP endpoint" },
          { title: "Custom local (command)", value: "local", description: "Command started over stdio" },
        ],
      });
      if (!template) return;

      const preset =
        template === "context7"
          ? { name: "context7", url: "https://mcp.context7.com/mcp" }
          : template === "sentry"
            ? { name: "sentry", url: "https://mcp.sentry.dev/mcp" }
            : { name: "", url: "" };

      const name = (
        await context.ui.dialog.prompt({
          title: "Server name",
          placeholder: "e.g. context7",
          value: preset.name,
        })
      )?.trim();
      if (!name) return;

      let definition: Record<string, unknown>;
      if (template === "local") {
        const commandLine = (
          await context.ui.dialog.prompt({
            title: "Command",
            description: "Executable and arguments; quote arguments that contain spaces.",
            placeholder: "npx -y @modelcontextprotocol/server-everything",
          })
        )?.trim();
        if (!commandLine) return;
        const command = shellSplit(commandLine);
        if (command.length === 0) return;
        definition = mcpDefinitionFromInput({ type: "local", command });
      } else {
        const url = (
          await context.ui.dialog.prompt({
            title: "Server URL",
            description: "Absolute http(s) Streamable HTTP endpoint.",
            placeholder: "https://example.com/mcp",
            value: preset.url,
          })
        )?.trim();
        if (!url) return;
        definition = mcpDefinitionFromInput({ type: "remote", url });
      }

      await previewAndRun(
        "Add MCP server",
        (dryRun) => addMcpServer({ ...editBase, name, scope, definition, dryRun }),
        { confirmLabel: "Add" },
      );
    })().catch((error: unknown) => {
      context.ui.toast.show({
        title: "Loadout failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
      });
    });
  };

  const openSkillActions = (skill: Skill) => {
    void context.ui.dialog
      .select<string>({
        title: `Skill: ${skill.id}`,
        options: [
          {
            title: skill.autoinvoke ? "Hide from model (autoinvoke off)" : "Show to model (autoinvoke on)",
            value: "toggle",
            description: "Edits metadata.opencode/autoinvoke in SKILL.md",
          },
          {
            title: "Edit description…",
            value: "description",
            description: skill.description ? truncateText(skill.description, 64) : "(no description)",
          },
          {
            title: skill.format === "dir" ? "Open SKILL.md in editor…" : "Open skill markdown in editor…",
            value: "open-file",
            description: `Open ${context.ui.format.path(skill.path)} with ${
              resolveEditorCommand()?.label ?? "read-only viewer (no editor found)"
            }`,
          },
          {
            title: "View SKILL.md (read-only)",
            value: "view-file",
            description: "Scrollable read-only viewer",
          },
          {
            title: "Remove skill",
            value: "remove",
            description: `Delete ${context.ui.format.path(skill.path)}`,
          },
          { title: "Close", value: "close" },
        ],
      })
      .then(async (choice) => {
        if (choice === "toggle") {
          const autoinvoke = skill.autoinvoke;
          await previewAndRun(
            autoinvoke ? "Hide skill from model" : "Show skill to model",
            (dryRun) => editSkill({ ...editBase, id: skill.id, autoinvoke: !autoinvoke, dryRun }),
            { confirmLabel: autoinvoke ? "Hide" : "Show" },
          );
          return;
        }
        if (choice === "description") {
          const value = await context.ui.dialog.prompt({
            title: `Description for ${skill.id}`,
            description: "Shown to the model so it knows when to use this skill. Leave empty to remove.",
            placeholder: "e.g. Prepare release notes and changelog",
            value: skill.description ?? "",
          });
          if (value === undefined) return;
          await previewAndRun(
            "Edit skill description",
            (dryRun) => editSkill({ ...editBase, id: skill.id, description: value, dryRun }),
            { confirmLabel: "Save" },
          );
          return;
        }
        if (choice === "open-file") {
          await openFileInEditor(skill.path, "Skill markdown");
          return;
        }
        if (choice === "view-file") {
          let text = skill.content;
          if (text === undefined) {
            try {
              text = fs.readFileSync(skill.path, "utf8");
            } catch (error) {
              context.ui.toast.show({
                title: "Loadout failed",
                message: `Could not read ${skill.path}: ${error instanceof Error ? error.message : String(error)}`,
                variant: "error",
                duration: 7000,
              });
              return;
            }
          }
          await showTextViewer({
            context,
            title: `Skill: ${skill.id} — SKILL.md (read-only)`,
            subtitle: fmtPath(skill.path),
            text,
          });
          return;
        }
        if (choice === "remove") {
          await previewAndRun(
            "Remove skill",
            (dryRun) => removeSkill({ ...editBase, id: skill.id, dryRun }),
            { confirmLabel: "Remove" },
          );
        }
      })
      .catch((error: unknown) => {
        context.ui.toast.show({
          title: "Loadout failed",
          message: error instanceof Error ? error.message : String(error),
          variant: "error",
        });
      });
  };

  const addSkillWizard = () => {
    void (async () => {
      const scope = await context.ui.dialog.select<"global" | "project">({
        title: "Add skill — scope",
        options: [
          { title: "Project", value: "project", description: "Create under .opencode/skills in this project" },
          { title: "Global", value: "global", description: "Create under ~/.config/opencode/skills" },
        ],
      });
      if (!scope) return;

      const id = (
        await context.ui.dialog.prompt({
          title: "Skill ID",
          description: "Lowercase kebab-case; becomes the folder name and skill ID.",
          placeholder: "e.g. release-notes",
        })
      )?.trim();
      if (!id) return;

      const name = (
        await context.ui.dialog.prompt({
          title: "Display name (optional)",
          placeholder: "e.g. Release Notes",
        })
      )?.trim();

      const description = (
        await context.ui.dialog.prompt({
          title: "Description",
          description: "When should the model use this skill? Required.",
          placeholder: "e.g. Prepare release notes and changelog",
        })
      )?.trim();
      if (!description) {
        context.ui.toast.show({ title: "Loadout", message: "A description is required.", variant: "warning" });
        return;
      }

      await previewAndRun(
        "Add skill",
        (dryRun) => addSkill({ ...editBase, id, scope, name: name || undefined, description, dryRun }),
        { confirmLabel: "Create" },
      );
    })().catch((error: unknown) => {
      context.ui.toast.show({
        title: "Loadout failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
      });
    });
  };

  const confirmAction = async (title: string, message: string, confirmLabel: string): Promise<boolean> => {
    try {
      return (
        (await context.ui.dialog.confirm({ title, message, label: { confirm: confirmLabel, cancel: "Cancel" } })) ===
        true
      );
    } catch {
      return false;
    }
  };

  const pluginTargetName = (plugin: PluginInfo): string => {
    if (plugin.target) return plugin.target;
    if (plugin.sourceType === "package") return plugin.sourceLabel.replace(/@[^/@]+$/, "");
    return plugin.sourcePath ?? plugin.sourceLabel;
  };

  const pluginResolvedName = (plugin: PluginInfo): string =>
    plugin.sourceType === "local" ? (plugin.sourcePath ?? plugin.target ?? plugin.id) : pluginTargetName(plugin);

  const pluginConfigScope = (plugin: PluginInfo): "project" | "global" =>
    plugin.scope === "project" ? "project" : "global";

  const checkPluginUpdate = async (plugin: PluginInfo) => {
    const target = pluginTargetName(plugin);
    try {
      const result = await context.client.plugin.check({
        location: { directory: projectDir() },
        target,
      });
      const outdated = result.data.some(
        (item) => item.source.type === "package" && item.source.target === target && item.source.outdated === true,
      );
      if (outdated) {
        context.ui.toast.show({
          title: "Plugin update available",
          message: `"${target}" has an available update. Open the actions menu again to update it.`,
          variant: "warning",
          duration: 7000,
        });
      } else {
        context.ui.toast.show({
          title: "Plugin up to date",
          message: `"${target}" has no available update.`,
          variant: "success",
          duration: 3500,
        });
      }
      await loadPluginsAndProjects();
    } catch (error) {
      context.ui.toast.show({
        title: "Check failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
        duration: 7000,
      });
    }
  };

  const updatePlugin = async (plugin: PluginInfo) => {
    const target = pluginTargetName(plugin);
    const ok = await confirmAction(
      "Update plugin",
      `Update package plugin "${target}" to the latest version?\n\nActive OpenCode locations reload after the update.`,
      "Update",
    );
    if (!ok) return;
    try {
      context.ui.toast.show({
        title: "Updating plugin",
        message: `Updating "${target}"…`,
        variant: "info",
        duration: 3000,
      });
      await context.client.plugin.update({
        location: { directory: projectDir() },
        targets: [target],
      });
      context.ui.toast.show({
        title: "Plugin updated",
        message: `Updated "${target}".`,
        variant: "success",
        duration: 4500,
      });
      await loadPluginsAndProjects();
      setTick((value) => value + 1);
      void syncLists();
    } catch (error) {
      context.ui.toast.show({
        title: "Update failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
        duration: 7000,
      });
    }
  };

  const reloadPlugins = async () => {
    const ok = await confirmAction(
      "Reload plugins & config",
      "Shut down and rebuild every loaded OpenCode location to reload plugins and configuration?\n\nPending permissions and forms are cancelled; running sessions continue at the next step boundary.",
      "Reload",
    );
    if (!ok) return;
    try {
      context.ui.toast.show({
        title: "Loadout",
        message: "Reloading plugins and config…",
        variant: "info",
        duration: 3000,
      });
      await context.client.location.reload();
      await loadPluginsAndProjects();
      setTick((value) => value + 1);
      await syncLists();
      context.ui.toast.show({
        title: "Loadout",
        message: "Reloaded plugins and config.",
        variant: "success",
        duration: 4000,
      });
    } catch (error) {
      context.ui.toast.show({
        title: "Reload failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
        duration: 7000,
      });
    }
  };

  const openPluginActions = (plugin: PluginInfo) => {
    const target = pluginTargetName(plugin);
    const isPackage = plugin.sourceType === "package" && target !== "";
    const options: Array<{ title: string; value: string; description?: string; disabled?: boolean }> = [];

    if (isPackage) {
      options.push({
        title: "Check for plugin update",
        value: "check-update",
        description: `Check "${target}" for available package updates`,
      });
      options.push({
        title: plugin.outdated ? "Update plugin (update available)" : "Update plugin",
        value: "update-plugin",
        description: plugin.updating ? "An update is already in progress" : `Update "${target}" to the latest version`,
        disabled: plugin.updating === true,
      });
    }

    if (plugin.configPath && plugin.scope !== "system") {
      if (plugin.removed) {
        options.push({
          title: "Enable in config",
          value: "enable-config",
          description: `Replace the remove directive in ${fmtPath(plugin.configPath)}`,
        });
      } else {
        options.push({
          title: "Remove plugin from config",
          value: "remove-config",
          description: `Remove from ${fmtPath(plugin.configPath)} (${pluginConfigScope(plugin)})`,
        });
      }
    } else if (isPackage && !plugin.configPath && plugin.scope !== "system") {
      options.push({
        title: "Enable in project config",
        value: "enable-project",
        description: "Append to this project's .opencode config plugins array",
      });
      options.push({
        title: "Enable in global config",
        value: "enable-global",
        description: "Append to the global opencode config plugins array",
      });
    }

    options.push({
      title: "Reload plugins & config",
      value: "reload-plugins",
      description: "Rebuild loaded locations to reload plugins/config (cancels pending forms)",
    });
    options.push({ title: "Close", value: "close" });

    void context.ui.dialog
      .select<string>({ title: `Plugin: ${plugin.id}`, options })
      .then(async (choice) => {
        if (!choice || choice === "close") return;
        if (choice === "check-update") {
          await checkPluginUpdate(plugin);
          return;
        }
        if (choice === "update-plugin") {
          await updatePlugin(plugin);
          return;
        }
        if (choice === "reload-plugins") {
          await reloadPlugins();
          return;
        }
        if (choice === "remove-config" && plugin.configPath) {
          await previewAndRun(
            "Remove plugin from config",
            (dryRun) =>
              removePluginFromConfig({
                projectDir: projectDir(),
                target,
                resolved: pluginResolvedName(plugin),
                configPath: plugin.configPath,
                scope: pluginConfigScope(plugin),
                dryRun,
              }),
            { confirmLabel: "Remove" },
          );
          return;
        }
        if (choice === "enable-config" && plugin.configPath) {
          await previewAndRun(
            "Enable plugin in config",
            (dryRun) =>
              setPluginConfigEnabled({
                projectDir: projectDir(),
                target,
                resolved: pluginResolvedName(plugin),
                configPath: plugin.configPath,
                scope: pluginConfigScope(plugin),
                dryRun,
              }),
            { confirmLabel: "Enable" },
          );
          return;
        }
        if (choice === "enable-project" || choice === "enable-global") {
          const scope = choice === "enable-project" ? "project" : "global";
          await previewAndRun(
            scope === "project" ? "Enable plugin in project config" : "Enable plugin in global config",
            (dryRun) =>
              setPluginConfigEnabled({
                projectDir: projectDir(),
                target,
                resolved: pluginResolvedName(plugin),
                scope,
                dryRun,
              }),
            { confirmLabel: "Enable" },
          );
        }
      })
      .catch((error: unknown) => {
        context.ui.toast.show({
          title: "Loadout failed",
          message: error instanceof Error ? error.message : String(error),
          variant: "error",
        });
      });
  };

  const toggleOnlyProjectsWithOverrides = () => {
    if (tab() !== "projects") return;
    const next = !onlyProjectsWithOverrides();
    setOnlyProjectsWithOverrides(next);
    projectController.set(0);
    context.ui.toast.show({
      title: "Loadout",
      message: next ? "Showing only projects with overrides" : "Showing all projects",
      variant: "info",
      duration: 2200,
    });
  };

  const jumpToProject = (project: ProjectOverview) => {
    if (!project.exists) {
      context.ui.toast.show({
        title: "Loadout",
        message: `Project directory no longer exists: ${project.directory}`,
        variant: "warning",
        duration: 4500,
      });
      return;
    }
    closeSearch();
    setOnlyProjectsWithOverrides(false);
    setMcpFilter("");
    setSkillFilter("");
    setAgentFilter("");
    setPluginFilter("");
    setCommandFilter("");
    setProjectFilter("");
    setDoctorFilter("");
    setToolFilter("");
    mcpController.set(0);
    skillController.set(0);
    agentController.set(0);
    pluginController.set(0);
    commandController.set(0);
    projectController.set(0);
    diagnosticController.set(0);
    setDetailScroll(0);
    setSyncedAt(undefined);
    const previousProject = projectDir();
    setKnownProjects((previous) =>
      mergeProjectList([previous, [{ directory: previousProject }, { directory: project.directory }]]),
    );
    if (canonicalDirectory(previousProject) !== canonicalDirectory(project.directory)) {
      setRecentProjects((previous) => [
        previousProject,
        ...previous.filter((dir) => canonicalDirectory(dir) !== canonicalDirectory(previousProject)),
      ].slice(0, 6));
    }
    setProjectDir(project.directory);
    setTab("mcp");
    setTick((value) => value + 1);
    void syncLists();
    void loadTools();
    void loadPluginsAndProjects();
    context.ui.toast.show({
      title: "Loadout",
      message: `Switched Loadout to ${project.name ?? project.directory}.`,
      variant: "info",
      duration: 3000,
    });
  };

  const editorLabel = () => resolveEditorCommand()?.label ?? "read-only viewer (no editor found)";

  const noEditorNotice = async (title: string, subtitle: string, text: string) => {
    context.ui.toast.show({
      title: "No editor found",
      message:
        "Set EDITOR or VISUAL (for example: export EDITOR=nano), or install nano/vim/vi. Showing a read-only viewer instead.",
      variant: "warning",
      duration: 7000,
    });
    await showTextViewer({
      context,
      title: `${title} (read-only — set $EDITOR to edit)`,
      subtitle,
      text,
    });
  };

  const runExternalEditorFile = async (file: string): Promise<"ok" | "no-editor" | "failed"> => {
    const editor = resolveEditorCommand();
    if (!editor) return "no-editor";
    try {
      await context.renderer.suspend();
      try {
        const proc = Bun.spawn({
          cmd: [...editor.command, file],
          cwd: projectDir(),
          env: process.env,
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        });
        const code = await proc.exited;
        if (code !== 0) {
          context.ui.toast.show({
            title: "Editor exited",
            message: `${editor.command[0]} exited with code ${code}.`,
            variant: "warning",
            duration: 4500,
          });
        }
      } finally {
        await context.renderer.resume();
      }
      return "ok";
    } catch (error) {
      context.ui.toast.show({
        title: "Loadout failed",
        message: `Could not open editor: ${error instanceof Error ? error.message : String(error)}`,
        variant: "error",
        duration: 7000,
      });
      return "failed";
    }
  };

  const openFileInEditor = async (file: string, viewerTitle: string) => {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      context.ui.toast.show({
        title: "Loadout failed",
        message: `Could not read ${file}: ${error instanceof Error ? error.message : String(error)}`,
        variant: "error",
        duration: 7000,
      });
      return;
    }
    if (!resolveEditorCommand()) {
      await noEditorNotice(viewerTitle, fmtPath(file), text);
      return;
    }
    const status = await runExternalEditorFile(file);
    if (status === "ok") refresh();
  };

  const editTextInEditor = async (
    text: string,
    title: string,
    fileName: string,
    viewerSubtitle: string,
  ): Promise<string | undefined> => {
    if (!resolveEditorCommand()) {
      await noEditorNotice(title, viewerSubtitle, text);
      return undefined;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loadout-edit-"));
    const file = path.join(dir, fileName);
    try {
      fs.writeFileSync(file, text, "utf8");
      const status = await runExternalEditorFile(file);
      if (status !== "ok") return undefined;
      return fs.readFileSync(file, "utf8");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const openAgentActions = (agent: Agent) => {
    const options: Array<{ title: string; value: string; description?: string }> = [
      {
        title: agent.origin === "config" ? "Open config in editor…" : "Open markdown in editor…",
        value: "open-file",
        description: `Open ${fmtPath(agent.path)} with ${editorLabel()}`,
      },
      {
        title: agent.origin === "config" ? "View definition (read-only)" : "View markdown (read-only)",
        value: "view",
        description: "Scrollable read-only viewer",
      },
      {
        title: "Edit description…",
        value: "description",
        description: agent.description ? truncateText(agent.description, 64) : "(no description)",
      },
      { title: "Edit mode…", value: "mode", description: `current: ${agent.mode}` },
      { title: "Edit model…", value: "model", description: agent.model ?? "(default model)" },
      {
        title: agent.hidden ? "Show in listings (hidden off)" : "Hide from listings (hidden on)",
        value: "toggle-hidden",
        description: `hidden: ${agent.hidden}`,
      },
      {
        title: agent.disabled ? "Enable agent" : "Disable agent",
        value: "toggle-disabled",
        description: `disabled: ${agent.disabled}`,
      },
      {
        title: "Remove agent",
        value: "remove",
        description: agent.origin === "config" ? `Remove from ${fmtPath(agent.path)}` : `Delete ${fmtPath(agent.path)}`,
      },
      { title: "Close", value: "close" },
    ];

    void context.ui.dialog
      .select<string>({ title: `Agent: ${agent.id}`, options })
      .then(async (choice) => {
        if (!choice || choice === "close") return;
        if (choice === "open-file") {
          await openFileInEditor(agent.path, agent.origin === "config" ? "Agent config" : "Agent markdown");
          return;
        }
        if (choice === "view") {
          await showTextViewer({
            context,
            title:
              agent.origin === "config"
                ? `Agent: ${agent.id} — definition (read-only)`
                : `Agent: ${agent.id} — markdown (read-only)`,
            subtitle: fmtPath(agent.path),
            text: agent.content,
          });
          return;
        }
        if (choice === "description") {
          const value = await context.ui.dialog.prompt({
            title: `Description for ${agent.id}`,
            description: "Shown to the model so it knows when to use this agent. Leave empty to remove.",
            placeholder: "e.g. Reviews changes for correctness",
            value: agent.description ?? "",
          });
          if (value === undefined) return;
          await previewAndRun(
            "Edit agent description",
            (dryRun) => editAgent({ ...editBase, id: agent.id, description: value, dryRun }),
            { confirmLabel: "Save" },
          );
          return;
        }
        if (choice === "mode") {
          const mode = await context.ui.dialog.select<"primary" | "subagent" | "all">({
            title: `Mode for ${agent.id}`,
            options: [
              { title: "Primary", value: "primary", description: "Top-level agent selectable by the user" },
              { title: "Subagent", value: "subagent", description: "Called by other agents as a subagent" },
              { title: "All", value: "all", description: "Usable as both primary and subagent" },
            ],
          });
          if (!mode) return;
          await previewAndRun("Edit agent mode", (dryRun) => editAgent({ ...editBase, id: agent.id, mode, dryRun }), {
            confirmLabel: "Save",
          });
          return;
        }
        if (choice === "model") {
          const value = await context.ui.dialog.prompt({
            title: `Model for ${agent.id}`,
            description: "Leave empty to use the default model.",
            placeholder: "e.g. anthropic/claude-sonnet-5-5",
            value: agent.model ?? "",
          });
          if (value === undefined) return;
          await previewAndRun(
            "Edit agent model",
            (dryRun) => editAgent({ ...editBase, id: agent.id, model: value, dryRun }),
            { confirmLabel: "Save" },
          );
          return;
        }
        if (choice === "toggle-hidden") {
          const hidden = !agent.hidden;
          await previewAndRun(
            hidden ? "Hide agent from listings" : "Show agent in listings",
            (dryRun) => editAgent({ ...editBase, id: agent.id, hidden, dryRun }),
            { confirmLabel: hidden ? "Hide" : "Show" },
          );
          return;
        }
        if (choice === "toggle-disabled") {
          const disabled = !agent.disabled;
          await previewAndRun(
            disabled ? "Disable agent" : "Enable agent",
            (dryRun) => editAgent({ ...editBase, id: agent.id, disabled, dryRun }),
            { confirmLabel: disabled ? "Disable" : "Enable" },
          );
          return;
        }
        if (choice === "remove") {
          await previewAndRun("Remove agent", (dryRun) => removeAgent({ ...editBase, id: agent.id, dryRun }), {
            confirmLabel: "Remove",
          });
        }
      })
      .catch((error: unknown) => {
        context.ui.toast.show({
          title: "Loadout failed",
          message: error instanceof Error ? error.message : String(error),
          variant: "error",
        });
      });
  };

  const commandViewText = (command: Command): { title: string; subtitle: string; text: string } => {
    if (command.origin === "markdown") {
      let text = command.content;
      if (text === undefined && command.path) {
        try {
          text = fs.readFileSync(command.path, "utf8");
        } catch {
          text = "";
        }
      }
      return {
        title: `Command: /${command.name} — markdown (read-only)`,
        subtitle: command.path ? fmtPath(command.path) : "",
        text: text ?? "",
      };
    }
    if (command.origin === "config") {
      return {
        title: `Command: /${command.name} — template (read-only)`,
        subtitle: command.path ? fmtPath(command.path) : "",
        text: command.template,
      };
    }
    return {
      title: `Command: /${command.name} (read-only)`,
      subtitle: "runtime",
      text: `Built-in / runtime command

${command.description ?? "(no description)"}

No template on disk.`,
    };
  };

  const editCommandTemplate = async (command: Command) => {
    if (command.origin === "markdown" && command.path) {
      await openFileInEditor(command.path, "Command markdown");
      return;
    }
    if (command.origin !== "config") return;
    const next = await editTextInEditor(
      command.template,
      `Command: /${command.name} — template`,
      `${command.name.replace(/[^A-Za-z0-9._-]/g, "_")}.md`,
      command.path ? fmtPath(command.path) : "config",
    );
    if (next === undefined) return;
    if (next === command.template) {
      context.ui.toast.show({ title: "Loadout", message: "No changes to command template.", variant: "info", duration: 3000 });
      return;
    }
    await previewAndRun(
      "Edit command template",
      (dryRun) => editCommand({ ...editBase, name: command.name, template: next, dryRun }),
      { confirmLabel: "Save" },
    );
  };

  const copyCommandName = (command: Command) => {
    const slash = `/${command.name}`;
    let copied = false;
    try {
      copied = context.renderer.copyToClipboardOSC52(slash);
    } catch {
      copied = false;
    }
    context.ui.toast.show({
      title: copied ? "Copied" : "Clipboard unavailable",
      message: copied ? `Copied ${slash} to the clipboard.` : `Copy the command manually: ${slash}`,
      variant: copied ? "success" : "warning",
      duration: 3500,
    });
  };

  const openCommandActions = (command: Command) => {
    const options: Array<{ title: string; value: string; description?: string }> = [];
    if (command.origin === "markdown") {
      options.push({
        title: "Open command markdown in editor…",
        value: "open-file",
        description: command.path ? `Open ${fmtPath(command.path)} with ${editorLabel()}` : `Open with ${editorLabel()}`,
      });
      options.push({
        title: "View markdown (read-only)",
        value: "view",
        description: "Scrollable read-only viewer",
      });
    } else if (command.origin === "config") {
      options.push({
        title: "Open template in editor…",
        value: "template",
        description: `Edit template with ${editorLabel()} (changes need confirmation)`,
      });
      options.push({
        title: "View template (read-only)",
        value: "view",
        description: "Scrollable read-only viewer",
      });
    } else {
      options.push({
        title: "View command (read-only)",
        value: "view",
        description: "Built-in/runtime command description",
      });
    }
    options.push({
      title: `Copy slash name (/${command.name})`,
      value: "copy",
      description: "Copy the slash command name to the clipboard",
    });
    if (command.origin === "config") {
      options.push({
        title: "Edit description…",
        value: "description",
        description: command.description ? truncateText(command.description, 64) : "(no description)",
      });
      options.push({
        title: "Edit agent…",
        value: "agent",
        description: command.agent ?? "(no agent)",
      });
      options.push({
        title: "Edit model…",
        value: "model",
        description: command.model ?? "(default model)",
      });
    }
    if (command.origin !== "runtime") {
      options.push({
        title: "Remove command",
        value: "remove",
        description: command.path ? `Remove ${fmtPath(command.path)}` : "Remove command",
      });
    }
    options.push({ title: "Close", value: "close" });

    void context.ui.dialog
      .select<string>({ title: `Command: /${command.name}`, options })
      .then(async (choice) => {
        if (!choice || choice === "close") return;
        if (choice === "open-file" && command.path) {
          await openFileInEditor(command.path, "Command markdown");
          return;
        }
        if (choice === "template") {
          await editCommandTemplate(command);
          return;
        }
        if (choice === "view") {
          const viewer = commandViewText(command);
          await showTextViewer({
            context,
            title: viewer.title,
            subtitle: viewer.subtitle,
            text: viewer.text,
          });
          return;
        }
        if (choice === "copy") {
          copyCommandName(command);
          return;
        }
        if (choice === "description") {
          const value = await context.ui.dialog.prompt({
            title: `Description for /${command.name}`,
            description: "Shown in command listings. Leave empty to remove.",
            placeholder: "e.g. Deploy the app",
            value: command.description ?? "",
          });
          if (value === undefined) return;
          await previewAndRun(
            "Edit command description",
            (dryRun) => editCommand({ ...editBase, name: command.name, description: value, dryRun }),
            { confirmLabel: "Save" },
          );
          return;
        }
        if (choice === "agent") {
          const value = await context.ui.dialog.prompt({
            title: `Agent for /${command.name}`,
            description: "Agent that runs this command. Leave empty to remove.",
            placeholder: "e.g. build",
            value: command.agent ?? "",
          });
          if (value === undefined) return;
          await previewAndRun(
            "Edit command agent",
            (dryRun) => editCommand({ ...editBase, name: command.name, agent: value, dryRun }),
            { confirmLabel: "Save" },
          );
          return;
        }
        if (choice === "model") {
          const value = await context.ui.dialog.prompt({
            title: `Model for /${command.name}`,
            description: "Model override. Leave empty to remove.",
            placeholder: "e.g. anthropic/claude-sonnet-5-5",
            value: command.model ?? "",
          });
          if (value === undefined) return;
          await previewAndRun(
            "Edit command model",
            (dryRun) => editCommand({ ...editBase, name: command.name, model: value, dryRun }),
            { confirmLabel: "Save" },
          );
          return;
        }
        if (choice === "remove") {
          await previewAndRun("Remove command", (dryRun) => removeCommand({ ...editBase, name: command.name, dryRun }), {
            confirmLabel: "Remove",
          });
        }
      })
      .catch((error: unknown) => {
        context.ui.toast.show({
          title: "Loadout failed",
          message: error instanceof Error ? error.message : String(error),
          variant: "error",
        });
      });
  };

  const addAgentWizard = () => {
    void (async () => {
      const scope = await context.ui.dialog.select<"global" | "project">({
        title: "Add agent — scope",
        options: [
          { title: "Project", value: "project", description: "Create under .opencode/agents in this project" },
          { title: "Global", value: "global", description: "Create under ~/.config/opencode/agents" },
        ],
      });
      if (!scope) return;
      const id = (
        await context.ui.dialog.prompt({
          title: "Agent ID",
          description: "File path/ID; use / for nested paths (e.g. team/reviewer).",
          placeholder: "e.g. reviewer or team/reviewer",
        })
      )?.trim();
      if (!id) return;
      const description = (
        await context.ui.dialog.prompt({
          title: "Agent description",
          description: "When should the model use this agent? Required.",
          placeholder: "e.g. Reviews changes for correctness",
        })
      )?.trim();
      if (!description) {
        context.ui.toast.show({ title: "Loadout", message: "A description is required.", variant: "warning" });
        return;
      }
      const mode = await context.ui.dialog.select<"primary" | "subagent" | "all">({
        title: "Agent mode",
        options: [
          { title: "Primary", value: "primary", description: "Top-level agent selectable by the user" },
          { title: "Subagent", value: "subagent", description: "Called by other agents as a subagent" },
          { title: "All", value: "all", description: "Usable as both primary and subagent" },
        ],
      });
      if (!mode) return;
      const model = (
        await context.ui.dialog.prompt({
          title: "Model (optional)",
          description: "Leave empty to use the default model.",
          placeholder: "e.g. anthropic/claude-sonnet-5-5",
        })
      )?.trim();
      await previewAndRun(
        "Add agent",
        (dryRun) => addAgent({ ...editBase, id, scope, description, mode, model: model || undefined, dryRun }),
        { confirmLabel: "Create", note: "Starter markdown is created; use Agent actions → Open markdown in editor to edit the prompt." },
      );
    })().catch((error: unknown) => {
      context.ui.toast.show({
        title: "Loadout failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
      });
    });
  };

  const addCommandWizard = () => {
    void (async () => {
      const scope = await context.ui.dialog.select<"global" | "project">({
        title: "Add command — scope",
        options: [
          { title: "Project", value: "project", description: "Add to this project's opencode config" },
          { title: "Global", value: "global", description: "Add to the global opencode config" },
        ],
      });
      if (!scope) return;
      const name = (
        await context.ui.dialog.prompt({
          title: "Command name",
          description: "Used as /name in OpenCode; letters, digits, : . _ - or /.",
          placeholder: "e.g. deploy",
        })
      )?.trim();
      if (!name) return;
      const template = (
        await context.ui.dialog.prompt({
          title: "Command template",
          description: "Prompt template; use $ARGUMENTS for arguments. Can be edited in $EDITOR later.",
          placeholder: "e.g. Deploy the app. Arguments: $ARGUMENTS",
        })
      )?.trim();
      if (!template) {
        context.ui.toast.show({ title: "Loadout", message: "A template is required.", variant: "warning" });
        return;
      }
      const description = (
        await context.ui.dialog.prompt({
          title: "Description (optional)",
          placeholder: "e.g. Deploy the app",
        })
      )?.trim();
      const agent = (
        await context.ui.dialog.prompt({
          title: "Agent (optional)",
          description: "Agent used to run the command. Leave empty for the default.",
          placeholder: "e.g. build",
        })
      )?.trim();
      await previewAndRun(
        "Add command",
        (dryRun) =>
          addCommand({
            ...editBase,
            name,
            scope,
            template,
            description: description || undefined,
            agent: agent || undefined,
            dryRun,
          }),
        { confirmLabel: "Create" },
      );
    })().catch((error: unknown) => {
      context.ui.toast.show({
        title: "Loadout failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
      });
    });
  };

  const openProjectConfig = async (project: ProjectOverview) => {
    if (project.layers.length === 0) {
      context.ui.toast.show({
        title: "Loadout",
        message: `No project config file found for ${project.name ?? project.directory}.\nExpected ${fmtPath(`${project.directory}/.opencode/opencode.json`)}.`,
        variant: "info",
        duration: 6000,
      });
      return;
    }
    const ordered = [...project.layers].reverse();
    if (ordered.length === 1) {
      await openFileInEditor(ordered[0]!.path, "Project config");
      return;
    }
    const chosen = await context.ui.dialog.select<string>({
      title: `Project config: ${project.name ?? project.directory}`,
      options: ordered.map((layer) => ({
        title: fmtPath(layer.path),
        value: layer.path,
        description: `${layer.kind} · ${layer.scope}`,
      })),
    });
    if (chosen) await openFileInEditor(chosen, "Project config");
  };

  const openProjectActions = (project: ProjectOverview) => {
    const overrideCount = report().crossProject.projects.filter((item) => item.overrides.length > 0).length;
    const total = report().crossProject.projects.length;
    const configLayers = project.layers;
    const options: Array<{ title: string; value: string; description?: string }> = [
      {
        title: "Jump to project's Loadout",
        value: "jump",
        description: `Switch Loadout to ${fmtPath(project.directory)}`,
      },
      {
        title: "Open project config",
        value: "open-config",
        description:
          configLayers.length === 0
            ? `No config file found (expected ${fmtPath(`${project.directory}/.opencode/opencode.json`)})`
            : configLayers.length === 1
              ? fmtPath(configLayers[0]!.path)
              : `${configLayers.length} config files — choose which to open`,
      },
      {
        title: onlyProjectsWithOverrides() ? "Show all projects" : "Show only projects with overrides",
        value: "toggle-overrides",
        description: `${overrideCount} of ${total} projects override global definitions`,
      },
      {
        title: "Refresh project registry",
        value: "refresh-projects",
        description: "Reload OpenCode's project list and rescan configs",
      },
      { title: "Close", value: "close" },
    ];

    void context.ui.dialog
      .select<string>({ title: `Project: ${project.name ?? project.directory}`, options })
      .then(async (choice) => {
        if (!choice || choice === "close") return;
        if (choice === "jump") {
          jumpToProject(project);
          return;
        }
        if (choice === "open-config") {
          await openProjectConfig(project);
          return;
        }
        if (choice === "toggle-overrides") {
          toggleOnlyProjectsWithOverrides();
          return;
        }
        if (choice === "refresh-projects") {
          await loadPluginsAndProjects();
          setTick((value) => value + 1);
          context.ui.toast.show({
            title: "Loadout",
            message: "Refreshed project registry and configs.",
            variant: "success",
            duration: 3000,
          });
        }
      })
      .catch((error: unknown) => {
        context.ui.toast.show({
          title: "Loadout failed",
          message: error instanceof Error ? error.message : String(error),
          variant: "error",
        });
      });
  };

  const openSelectedActions = () => {
    if (tab() === "mcp") {
      const row = mcpController.selected();
      if (row) openMcpActions(row.server);
    } else if (tab() === "skills") {
      const row = skillController.selected();
      if (row) openSkillActions(row.skill);
    } else if (tab() === "agents") {
      const row = agentController.selected();
      if (row) openAgentActions(row.agent);
    } else if (tab() === "commands") {
      const row = commandController.selected();
      if (row) openCommandActions(row.command);
    } else if (tab() === "plugins") {
      const row = pluginController.selected();
      if (row) openPluginActions(row.plugin);
    } else if (tab() === "projects") {
      const row = projectController.selected();
      if (row) openProjectActions(row.project);
    }
  };

  const openAddWizard = () => {
    if (tab() === "mcp") addMcpWizard();
    else if (tab() === "skills") addSkillWizard();
    else if (tab() === "agents") addAgentWizard();
    else if (tab() === "commands") addCommandWizard();
  };

  const toggleSelected = () => {
    if (tab() === "mcp") {
      const row = mcpController.selected();
      if (!row) return;
      const disabled = row.server.disabled;
      void previewAndRun(
        disabled ? "Enable MCP server" : "Disable MCP server",
        (dryRun) => setMcpDisabled({ ...editBase, name: row.server.name, disabled: !disabled, dryRun }),
        { confirmLabel: disabled ? "Enable" : "Disable" },
      );
    } else if (tab() === "skills") {
      const row = skillController.selected();
      if (!row) return;
      const autoinvoke = row.skill.autoinvoke;
      void previewAndRun(
        autoinvoke ? "Hide skill from model" : "Show skill to model",
        (dryRun) => editSkill({ ...editBase, id: row.skill.id, autoinvoke: !autoinvoke, dryRun }),
        { confirmLabel: autoinvoke ? "Hide" : "Show" },
      );
    }
  };

  const currentFilter = () => {
    switch (tab()) {
      case "mcp":
        return mcpFilter();
      case "skills":
        return skillFilter();
      case "agents":
        return agentFilter();
      case "plugins":
        return pluginFilter();
      case "commands":
        return commandFilter();
      case "projects":
        return projectFilter();
      default:
        return doctorFilter();
    }
  };

  const setCurrentFilter = (value: string) => {
    switch (tab()) {
      case "mcp":
        setMcpFilter(value);
        mcpController.set(0);
        break;
      case "skills":
        setSkillFilter(value);
        skillController.set(0);
        break;
      case "agents":
        setAgentFilter(value);
        agentController.set(0);
        break;
      case "plugins":
        setPluginFilter(value);
        pluginController.set(0);
        break;
      case "commands":
        setCommandFilter(value);
        commandController.set(0);
        break;
      case "projects":
        setProjectFilter(value);
        projectController.set(0);
        break;
      default:
        setDoctorFilter(value);
        diagnosticController.set(0);
        break;
    }
  };

  const searchValue = () => (searchTarget() === "tools" ? toolFilter() : currentFilter());
  const setSearchValue = (value: string) => {
    if (searchTarget() === "tools") setToolFilter(value);
    else setCurrentFilter(value);
  };

  const closeSearch = () => {
    if (searchTarget() === undefined) return;
    searchInput?.blur();
    setSearchTarget(undefined);
    popSearchMode?.();
    popSearchMode = undefined;
  };

  const openSearch = (target: "list" | "tools" = "list") => {
    if (searchTarget() !== undefined) return;
    if (target === "tools" && tab() !== "mcp") return;
    setSearchTarget(target);
    popSearchMode = context.keymap.mode.push("loadout-search");
  };

  const toggleToolDescriptions = () => {
    if (tab() !== "mcp") return;
    const next = !showToolDescriptions();
    setShowToolDescriptions(next);
    context.ui.toast.show({
      title: "Loadout",
      message: next ? "Tool descriptions shown" : "Tool descriptions hidden",
      variant: "info",
      duration: 2000,
    });
  };

  const undoLastChange = () => {
    void (async () => {
      const backups = listBackups(editBase);
      if (backups.length === 0) {
        context.ui.toast.show({
          title: "Loadout",
          message: "No backups found to restore.",
          variant: "info",
          duration: 3000,
        });
        return;
      }
      const latest = backups[0]!;
      let preview: ReturnType<typeof restoreBackup>;
      try {
        preview = restoreBackup({ ...editBase, id: latest.id, dryRun: true });
      } catch (error) {
        context.ui.toast.show({
          title: "Loadout failed",
          message: error instanceof Error ? error.message : String(error),
          variant: "error",
          duration: 7000,
        });
        return;
      }
      if (preview.diff.length === 0) {
        context.ui.toast.show({ title: "Loadout", message: preview.summary, variant: "info", duration: 3500 });
        return;
      }
      const ok = await showDiffConfirm({
        context,
        title: "Undo last change",
        summary: preview.summary,
        note: `Restores backup ${latest.id} (${latest.kind}, ${latest.label}). The current state is backed up first.`,
        warnings: [],
        changes: [
          { file: preview.file, scope: preview.scope, created: false, changed: true, diff: preview.diff },
        ],
        confirmLabel: "Restore",
        fmtPath: context.ui.format.path,
      });
      if (!ok) return;
      try {
        const result = restoreBackup({ ...editBase, id: latest.id });
        setTick((value) => value + 1);
        void syncLists();
        void loadTools();
        scheduleToolsReload();
        context.ui.toast.show({ title: "Loadout", message: result.summary, variant: "success", duration: 4500 });
      } catch (error) {
        context.ui.toast.show({
          title: "Loadout failed",
          message: error instanceof Error ? error.message : String(error),
          variant: "error",
          duration: 7000,
        });
      }
    })();
  };

  const switchTab = (next: Tab) => {
    closeSearch();
    setTab(next);
  };

  const cycleTab = (delta: number) => {
    const order: Tab[] = ["mcp", "skills", "agents", "plugins", "commands", "projects", "doctor"];
    const current = order.indexOf(tab());
    switchTab(order[(current + delta + order.length) % order.length]!);
  };

  const clearFilter = () => {
    if (tab() === "mcp" && toolFilter() !== "") {
      setToolFilter("");
      return;
    }
    if (tab() === "projects" && (projectFilter() !== "" || onlyProjectsWithOverrides())) {
      setProjectFilter("");
      setOnlyProjectsWithOverrides(false);
      projectController.set(0);
      return;
    }
    if (currentFilter() !== "") setCurrentFilter("");
  };

  const pageSize = () => Math.max(1, layout().listRows - 1);

  context.keymap.layer(() => ({
    commands: [
      { bind: "escape", title: "Back", group: "Loadout", run: props.onClose },
      { bind: "up,k", title: "Previous item", group: "Loadout", run: () => activeController().move(-1) },
      { bind: "down,j", title: "Next item", group: "Loadout", run: () => activeController().move(1) },
      { bind: "pageup,ctrl+u", title: "Page up", group: "Loadout", run: () => activeController().move(-pageSize(), false) },
      { bind: "pagedown,ctrl+d", title: "Page down", group: "Loadout", run: () => activeController().move(pageSize(), false) },
      { bind: "home", title: "First item", group: "Loadout", run: () => activeController().set(0) },
      { bind: "end", title: "Last item", group: "Loadout", run: () => activeController().set(activeRows().length - 1) },
      { bind: "tab", title: "Next tab", group: "Loadout", run: () => cycleTab(1) },
      { bind: "shift+tab", title: "Previous tab", group: "Loadout", run: () => cycleTab(-1) },
      { bind: "left", title: "Previous tab", group: "Loadout", run: () => cycleTab(-1) },
      { bind: "right", title: "Next tab", group: "Loadout", run: () => cycleTab(1) },
      { bind: "1", title: "MCP tab", group: "Loadout", run: () => switchTab("mcp") },
      { bind: "2", title: "Skills tab", group: "Loadout", run: () => switchTab("skills") },
      { bind: "3", title: "Agents tab", group: "Loadout", run: () => switchTab("agents") },
      { bind: "4", title: "Plugins tab", group: "Loadout", run: () => switchTab("plugins") },
      { bind: "5", title: "Commands tab", group: "Loadout", run: () => switchTab("commands") },
      { bind: "6", title: "Projects tab", group: "Loadout", run: () => switchTab("projects") },
      { bind: "7", title: "Doctor tab", group: "Loadout", run: () => switchTab("doctor") },
      { bind: "return", title: "Actions for selected item", group: "Loadout", run: openSelectedActions },
      { bind: "a", title: "Add MCP server or skill", group: "Loadout", run: openAddWizard },
      { bind: "t", title: "Toggle enabled/disabled", group: "Loadout", run: toggleSelected },
      { bind: "]", title: "Scroll details down", group: "Loadout", run: () => scrollDetail("down", 3) },
      { bind: "[", title: "Scroll details up", group: "Loadout", run: () => scrollDetail("up", 3) },
      { bind: "/", title: "Search / filter list", group: "Loadout", run: () => openSearch("list") },
      { bind: "f", title: "Filter MCP tools", group: "Loadout", run: () => openSearch("tools") },
      { bind: "c", title: "Toggle MCP tool descriptions", group: "Loadout", run: toggleToolDescriptions },
      { bind: "o", title: "Only projects with overrides", group: "Loadout", run: toggleOnlyProjectsWithOverrides },
      { bind: "x", title: "Clear filter or tool filter", group: "Loadout", run: clearFilter },
      { bind: "u", title: "Undo last change (restore backup)", group: "Loadout", run: undoLastChange },
      { bind: "r", title: "Refresh loadout", group: "Loadout", run: refresh },
    ],
  }));

  context.keymap.layer(() => ({
    mode: "loadout-search",
    commands: [
      { bind: "escape", title: "Close search", group: "Loadout", run: closeSearch },
      { bind: "return", title: "Finish search", group: "Loadout", run: closeSearch },
    ],
  }));

  type TabDensity = "full" | "compact" | "short" | "minimal";

  const tabDensity = (): TabDensity => {
    const width = dimensions().width;
    if (width >= 116) return "full";
    if (width >= 96) return "compact";
    if (width >= 78) return "short";
    return "minimal";
  };

  const tabLabel = (
    key: number,
    name: string,
    shortName: string,
    shown: number,
    total: number,
    filtered: boolean,
  ): string => {
    const density = tabDensity();
    if (density === "minimal") return `${key}`;
    const title = density === "short" ? shortName : name;
    if (density === "full") return `${key} ${title} ${filtered ? `${shown}/${total}` : total}`;
    return `${key} ${title}`;
  };

  const mcpLabel = () =>
    tabLabel(1, "MCP", "MCP", mcpRows().length, report().mcp.length, mcpFilter().trim() !== "");
  const skillLabel = () =>
    tabLabel(2, "Skills", "Skills", skillRows().length, report().skills.length, skillFilter().trim() !== "");
  const agentLabel = () =>
    tabLabel(3, "Agents", "Agents", agentRows().length, report().agents.length, agentFilter().trim() !== "");
  const pluginLabel = () =>
    tabLabel(4, "Plugins", "Plugins", pluginRows().length, report().plugins.length, pluginFilter().trim() !== "");
  const commandLabel = () =>
    tabLabel(5, "Commands", "Cmds", commandRows().length, report().commands.length, commandFilter().trim() !== "");
  const projectLabel = () =>
    tabLabel(
      6,
      "Projects",
      "Projs",
      projectRows().length,
      report().crossProject.projects.length,
      projectFilter().trim() !== "" || onlyProjectsWithOverrides(),
    );
  const doctorLabel = () =>
    tabLabel(7, "Doctor", "Doc", diagnosticRows().length, report().diagnostics.length, doctorFilter().trim() !== "");

  const positionLabel = () => {
    const win = windowed();
    if (win.total === 0) return "0 of 0";
    return `${win.start + 1}–${win.start + win.items.length} of ${win.total}`;
  };

  const listTitle = () => {
    switch (tab()) {
      case "mcp":
        return "MCP servers";
      case "skills":
        return "Skills";
      case "agents":
        return "Agents";
      case "plugins":
        return "Plugins";
      case "commands":
        return "Commands";
      case "projects":
        return "Projects";
      default:
        return "Diagnostics";
    }
  };

  const emptyText = () => {
    switch (tab()) {
      case "mcp":
        return mcpFilter() ? "No MCP servers match this filter." : "No MCP servers configured.";
      case "skills":
        return skillFilter() ? "No skills match this filter." : "No skills found.";
      case "agents":
        return agentFilter() ? "No agents match this filter." : "No agents found.";
      case "plugins":
        return pluginFilter() ? "No plugins match this filter." : "No plugins found.";
      case "commands":
        return commandFilter() ? "No commands match this filter." : "No commands found.";
      case "projects":
        if (projectFilter()) return "No projects match this filter.";
        if (onlyProjectsWithOverrides()) return "No projects with overrides — o shows all.";
        return "No projects found.";
      default:
        return doctorFilter() ? "No diagnostics match this filter." : "No diagnostics — all good.";
    }
  };

  const detailTitle = () => {
    switch (tab()) {
      case "mcp":
        return mcpDetailTitle();
      case "skills":
        return "Skill details";
      case "agents":
        return "Agent details";
      case "plugins":
        return "Plugin details";
      case "commands":
        return "Command details";
      case "projects":
        return "Project details";
      default:
        return "Diagnostic details";
    }
  };

  const statusLabel = () => {
    if (syncing()) return { text: "syncing…", tone: "info" as Tone };
    if (liveServers() !== undefined && liveSkills() !== undefined) return { text: "● live", tone: "success" as Tone };
    if (syncedAt()) return { text: "offline", tone: "warning" as Tone };
    return { text: "loading…", tone: "muted" as Tone };
  };

  const refreshedText = () => {
    const at = syncedAt();
    if (!at) return "";
    return ` · refreshed ${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
  };

  const filterSummary = () => {
    const parts: string[] = [];
    if (activeFilter() !== "") parts.push(`filter "${activeFilter()}"`);
    if (tab() === "mcp" && toolFilter() !== "") parts.push(`tools "${toolFilter()}"`);
    if (tab() === "projects" && onlyProjectsWithOverrides()) parts.push("only overrides");
    return parts.join(" · ");
  };

  const footerText = () => {
    if (tab() === "projects") {
      return layout().wide
        ? "↑↓/jk move · ←→/tab tabs · enter actions · o only overrides · / search · x clear · r refresh · esc back"
        : "↑↓ move · ←→ tabs · 1-7 · enter actions · o overrides · / search · esc back";
    }
    return layout().wide
      ? "↑↓/jk move · ←→/tab tabs · / search · f tools · c descriptions · u undo · enter actions · a add · t toggle · [ ] scroll · r refresh · esc back"
      : "↑↓ move · ←→ tabs · 1-7 · / search · f tools · c desc · u undo · enter · a add · t toggle · esc back";
  };

  const totalWidth = () => dimensions().width;

  return (
    <box
      width={totalWidth()}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background.base}
    >
      <box height={2} flexShrink={0} paddingLeft={2} paddingRight={2} flexDirection="column">
        <box height={1} flexDirection="row">
          <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
            <b>OpenCode loadout</b>
            <span style={{ fg: theme.text.muted }}> · {fmtPath(projectDir())}</span>
          </text>
          <text fg={toneColor(theme, statusLabel().tone)} wrapMode="none" flexShrink={0}>
            {" "}
            {statusLabel().text}
          </text>
        </box>
        <text fg={theme.text.muted} wrapMode="none" truncate>
          {summaryText(report(), !layout().wide)}
          {layout().wide ? refreshedText() : ""}
        </text>
      </box>

      <box height={1} flexShrink={0} paddingLeft={2} paddingRight={2} flexDirection="row" gap={0}>
        <TabChip theme={theme} label={mcpLabel()} active={tab() === "mcp"} onSelect={() => switchTab("mcp")} />
        <TabSeparator theme={theme} />
        <TabChip theme={theme} label={skillLabel()} active={tab() === "skills"} onSelect={() => switchTab("skills")} />
        <TabSeparator theme={theme} />
        <TabChip theme={theme} label={agentLabel()} active={tab() === "agents"} onSelect={() => switchTab("agents")} />
        <TabSeparator theme={theme} />
        <TabChip theme={theme} label={pluginLabel()} active={tab() === "plugins"} onSelect={() => switchTab("plugins")} />
        <TabSeparator theme={theme} />
        <TabChip theme={theme} label={commandLabel()} active={tab() === "commands"} onSelect={() => switchTab("commands")} />
        <TabSeparator theme={theme} />
        <TabChip theme={theme} label={projectLabel()} active={tab() === "projects"} onSelect={() => switchTab("projects")} />
        <TabSeparator theme={theme} />
        <TabChip theme={theme} label={doctorLabel()} active={tab() === "doctor"} onSelect={() => switchTab("doctor")} />
        <box flexGrow={1} />
        <Show
          when={searchTarget() !== undefined}
          fallback={
            filterSummary() !== "" ? (
              <text fg={theme.text.feedback.warning.base} wrapMode="none" truncate flexShrink={1}>
                {filterSummary()} · x clear
              </text>
            ) : (
              <text fg={theme.text.faint} wrapMode="none" flexShrink={0}>
                / search
              </text>
            )
          }
        >
          <box
            width={dimensions().width >= 96 ? 20 : 12}
            height={1}
            paddingLeft={1}
            backgroundColor={theme.background.raised.base}
          >
            <input
              flexGrow={1}
              placeholder={searchTarget() === "tools" ? "Filter tools…" : "Filter list…"}
              placeholderColor={theme.text.muted}
              textColor={theme.text.base}
              focusedTextColor={theme.text.base}
              backgroundColor="transparent"
              focusedBackgroundColor="transparent"
              cursorColor={theme.text.base}
              onInput={(value) => setSearchValue(value)}
              ref={(input) => {
                searchInput = input;
                input.value = searchValue();
                setTimeout(() => {
                  if (searchInput && !searchInput.isDestroyed) searchInput.focus();
                }, 1);
              }}
            />
          </box>
        </Show>
      </box>

      <box
        height={layout().contentHeight}
        flexShrink={0}
        flexDirection={layout().wide ? "row" : "column"}
      >
        <ListPane
          theme={theme}
          width={layout().listWidth}
          height={layout().listHeight}
          title={listTitle()}
          position={positionLabel()}
          rows={windowed().items}
          start={windowed().start}
          selectedIndex={activeController().index()}
          titleWidth={titleWidth()}
          onSelect={(index) => activeController().set(index)}
          onWheel={(direction, amount) => activeController().move(direction === "down" ? amount : -amount, false)}
          emptyText={emptyText()}
        />
        <Show when={layout().wide}>
          <box width={1} height={layout().contentHeight} flexShrink={0} backgroundColor={theme.border.base} />
        </Show>
        <DetailPane
          theme={theme}
          title={detailTitle()}
          position={detailPosition()}
          width={layout().detailWidth}
          height={layout().detailHeight}
          lines={detailView().lines}
          onWheel={(direction, amount) => scrollDetail(direction, amount)}
        />
      </box>

      <box height={2} flexShrink={0} flexDirection="column" backgroundColor={theme.background.raised.base}>
        <box height={1} paddingLeft={2} paddingRight={2} flexDirection="row">
          <text fg={theme.text.muted} wrapMode="none" truncate>
            {footerText()}
          </text>
        </box>
        {/* The app-wide feature footer overlays the terminal's final row. */}
        <box height={1} />
      </box>
    </box>
  );
}

function TabChip(props: { theme: Theme; label: string; active: boolean; onSelect: () => void }) {
  return (
    <box
      height={1}
      paddingLeft={0}
      paddingRight={0}
      flexShrink={0}
      backgroundColor={props.active ? props.theme.background.action.primary.focused : undefined}
      onMouseDown={() => props.onSelect()}
    >
      <text
        fg={props.active ? props.theme.text.action.primary.focused : props.theme.text.muted}
        wrapMode="none"
      >
        {props.label}
      </text>
    </box>
  );
}

function TabSeparator(props: { theme: Theme }) {
  return (
    <text fg={props.theme.text.faint} wrapMode="none" flexShrink={0}>
      {"│ "}
    </text>
  );
}

function RowView(props: {
  theme: Theme;
  row: ListRow;
  titleWidth: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const glyphColor = () =>
    props.selected ? props.theme.text.action.primary.focused : toneColor(props.theme, props.row.badge.tone);
  const titleColor = () => (props.selected ? props.theme.text.action.primary.focused : props.theme.text.base);
  const metaColor = () => {
    if (props.selected) return props.theme.text.action.secondary.focused;
    return props.row.metaTone ? toneColor(props.theme, props.row.metaTone) : props.theme.text.muted;
  };

  return (
    <box
      height={1}
      flexDirection="row"
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={props.selected ? props.theme.background.action.primary.focused : undefined}
      onMouseDown={() => props.onSelect()}
    >
      <text fg={glyphColor()} wrapMode="none" flexShrink={0}>
        {props.row.badge.symbol}{" "}
      </text>
      <text fg={titleColor()} wrapMode="none" flexShrink={0}>
        {truncateText(props.row.title, props.titleWidth).padEnd(props.titleWidth)}
      </text>
      <text fg={metaColor()} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
        {" "}
        {props.row.meta}
      </text>
    </box>
  );
}

function ListPane(props: {
  theme: Theme;
  width: number;
  height: number;
  title: string;
  position: string;
  rows: readonly ListRow[];
  start: number;
  selectedIndex: number;
  titleWidth: number;
  onSelect: (index: number) => void;
  onWheel: (direction: "up" | "down", amount: number) => void;
  emptyText: string;
}) {
  return (
    <box
      width={props.width}
      height={props.height}
      flexShrink={0}
      flexDirection="column"
      paddingLeft={2}
      paddingRight={1}
      onMouseScroll={(event) => {
        const scroll = scrollEvent(event);
        if (!scroll) return;
        event.stopPropagation();
        props.onWheel(scroll.direction, scroll.amount);
      }}
    >
      <box height={1} flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={props.theme.text.muted} wrapMode="none">
          {props.title}
        </text>
        <text fg={props.theme.text.faint} wrapMode="none" flexShrink={0}>
          {props.position}
        </text>
      </box>
      <Show
        when={props.rows.length > 0}
        fallback={
          <box paddingLeft={1} paddingTop={1}>
            <text fg={props.theme.text.muted} wrapMode="none">
              {props.emptyText}
            </text>
          </box>
        }
      >
        <For each={props.rows}>
          {(row, index) => (
            <RowView
              theme={props.theme}
              row={row}
              titleWidth={props.titleWidth}
              selected={props.start + index() === props.selectedIndex}
              onSelect={() => props.onSelect(props.start + index())}
            />
          )}
        </For>
      </Show>
    </box>
  );
}

function DetailPane(props: {
  theme: Theme;
  title: string;
  position: string;
  width: number;
  height: number;
  lines: DisplayLine[];
  onWheel: (direction: "up" | "down", amount: number) => void;
}) {
  return (
    <box
      width={props.width}
      height={props.height}
      flexShrink={0}
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      onMouseScroll={(event) => {
        const scroll = scrollEvent(event);
        if (!scroll) return;
        event.stopPropagation();
        props.onWheel(scroll.direction, scroll.amount);
      }}
    >
      <box height={1} flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={props.theme.text.muted} wrapMode="none">
          {props.title}
        </text>
        <text fg={props.theme.text.faint} wrapMode="none" flexShrink={0}>
          {props.position}
        </text>
      </box>
      <For each={props.lines}>
        {(line) => (
          <text
            fg={toneColor(props.theme, line.tone)}
            attributes={line.bold ? TextAttributes.BOLD : undefined}
            wrapMode="none"
          >
            {line.text === "" ? " " : line.text}
          </text>
        )}
      </For>
    </box>
  );
}
